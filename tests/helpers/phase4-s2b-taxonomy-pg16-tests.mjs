/**
 * tests/helpers/phase4-s2b-taxonomy-pg16-tests.mjs
 *
 * Behavioral test suite for Wave-1 Vertical 4 (`harvester-settings`):
 * - Stage-0 dynamic volume routing (`0` noop, `<= 200` inline, `> 200` `2..20` sharded)
 * - Compressed `gzip+base64` manifest round-trip & disjoint balanced shard slicing
 * - Stage-1 `--from-manifest` (`0` discovery SQL, `0` DB during HTTP, cache-only write)
 * - Stage-2 consolidated `--finalize` domain back-sync, true folder totals & VPS invalidate
 * - Differentiated `7d` active vs `60d` pin annotation cooldowns (`0` delay on `pending`) & uncapped `campaign_sync`
 * - Deterministic `withManagedCloudflaredTunnel` lifecycle (`0` orphan PIDs)
 * (< 445 LOC, 0 node:fs).
 */

import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  encodeHarvestManifest,
  decodeHarvestManifest,
  sliceManifestForShard,
  computeDynamicShardPlan
} from '../../scripts/lib/taxonomy-manifest-planner.mjs';
import { withManagedCloudflaredTunnel } from '../../scripts/lib/db-managed-tunnel.mjs';
import {
  collectPriorityTermsForScope,
  collectShardedGlobalDueTerms
} from '../../scripts/lib/taxonomy-harvester-queries.mjs';
import {
  harvestTermsFromManifest,
  finalizeTaxonomyHarvest,
  notifyVpsCacheInvalidate,
  dispatchOrRunTaxonomySync
} from '../../scripts/lib/taxonomy-harvester-core.mjs';
import { createMockSql, withMockedGlobalFetch } from './mock-harness.mjs';

export function registerPhase4S2bTaxonomyFleetTests() {
  describe('51D. Stage-0 Dynamic Volume Routing & Compressed gzip+base64 Manifest Codec', () => {
    it('routes 0->noop and scales 1..20 dynamic shards across standalone and fan-out triggers accurately', () => {
      assert.deepEqual(computeDynamicShardPlan(0), { strategy: 'noop', shardCount: 0, shards: [] });
      assert.deepEqual(computeDynamicShardPlan(1), {
        strategy: 'sharded', shardCount: 1, shards: [{ worker_index: 0, worker_total: 1, shard_slot: 1 }]
      });
      const p3 = computeDynamicShardPlan(3);
      assert.equal(p3.strategy, 'sharded');
      assert.deepEqual(p3.shards, [
        { worker_index: 0, worker_total: 3, shard_slot: 1 },
        { worker_index: 1, worker_total: 3, shard_slot: 2 },
        { worker_index: 2, worker_total: 3, shard_slot: 3 }
      ]);
      assert.deepEqual([20, 200, 5000].map((n) => computeDynamicShardPlan(n).shardCount), [20, 20, 20]);
      assert.deepEqual(
        [1, 4, 20, 500].map((n) => computeDynamicShardPlan(n, { triggerSource: 'fanout' }).shardCount),
        [1, 4, 20, 20]
      );
    });

    it('round-trips gzip+base64 manifests with compression, dedup, and disjoint balanced shard slicing', () => {
      assert.equal(encodeHarvestManifest([]), '');
      assert.deepEqual(decodeHarvestManifest(''), []);

      const input = Array.from({ length: 450 }, (_, i) => ({
        slug: `healthy-dinner-idea-${i}`,
        term: `Healthy Dinner Idea ${i}`
      }));
      input.push({ slug: 'healthy-dinner-idea-0', term: 'Duplicate Should Dedup' });

      const encoded = encodeHarvestManifest(input);
      const rawJsonLen = JSON.stringify(input.slice(0, 450).map((x) => [x.slug, x.term])).length;
      assert.ok(encoded.length > 0 && encoded.length < rawJsonLen, 'gzip+base64 manifest must compress below raw JSON');

      const decoded = decodeHarvestManifest(encoded);
      assert.equal(decoded.length, 450);
      assert.deepEqual(decoded[0], { slug: 'healthy-dinner-idea-0', term: 'Healthy Dinner Idea 0' });
      assert.deepEqual(decoded[449], { slug: 'healthy-dinner-idea-449', term: 'Healthy Dinner Idea 449' });

      const seen = new Set();
      const counts = [];
      for (let wi = 0; wi < 20; wi++) {
        const part = sliceManifestForShard(decoded, wi, 20);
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
      const manifest = encodeHarvestManifest([
        { slug: 'sheet-pan-chicken', term: 'Sheet Pan Chicken' },
        { slug: 'oven-baked-salmon', term: 'Oven Baked Salmon' },
        { slug: 'ghost-term-404', term: 'Ghost Term 404' },
        { slug: 'transient-glitch', term: 'Transient Glitch' }
      ]);

      const timeline = [];
      const sqlQueries = [];
      const writtenCacheRows = [];
      const writeSql = createMockSql((q, vals) => {
        sqlQueries.push(q);
        timeline.push('db_write');
        for (const v of vals) {
          const raw = v && typeof v === 'object' && 'value' in v ? v.value : v;
          const parsed = typeof raw === 'string' && raw.startsWith('[') ? JSON.parse(raw) : raw;
          if (Array.isArray(parsed) && parsed.length && parsed[0]?.payload) writtenCacheRows.push(...parsed);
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

      const mappedWrite = writtenCacheRows.find((r) => r.filter_key === 'sheet-pan-chicken')?.payload;
      assert.deepEqual([mappedWrite?.search_volume, mappedWrite?.has_explicit_volume, mappedWrite?.url_name, mappedWrite?.feed_update_time], [0, true, 'sheet-pan-chicken', '2026-12-09T12:00:00Z'], 'P1-2: shard must preserve explicit 0, has_explicit_volume, url_name & feed_update_time');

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
      assert.equal(sqlQueries.length, 1, 'Shard must issue strictly 1 batched trends_cache upsert');
      assert.match(sqlQueries[0], /INSERT INTO trends_cache/i);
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
    });

    it('runs 1 consolidated Stage-2 domain back-sync, stamps true post-harvest folder totals & retries VPS cache invalidate', async () => {
      let stampedMeta = null;
      const queries = [];
      const sql = createMockSql((q, vals) => {
        queries.push(q);
        if (/FROM trends_cache/i.test(q) && /cache_kind = 'interest_taxonomy'/i.test(q)) {
          return [
            {
              filter_key: 'sheet-pan-chicken',
              updated_at: new Date().toISOString(),
              payload: { mapped: true, interest_id: '98001', name: 'Sheet Pan Chicken', search_volume: 185000, seo_breadcrumbs: ['Food', 'Dinner'] }
            },
            {
              filter_key: 'air-fryer-hacks',
              updated_at: new Date().toISOString(),
              payload: { mapped: true, interest_id: '98002', name: 'Air Fryer Hacks', search_volume: 92000, seo_breadcrumbs: [] }
            },
            {
              filter_key: 'ghost-term-404',
              updated_at: new Date().toISOString(),
              payload: { mapped: false, reason: 'http_404' }
            }
          ];
        }
        if (/UPDATE tracked_keywords/i.test(q)) return [{ id: 1 }, { id: 2 }];
        if (/UPDATE keyword_expansions/i.test(q)) return [{ id: 10 }, { id: 11 }, { id: 12 }];
        if (/FROM keyword_folders kf/i.test(q) && /WHERE kf\.id =/i.test(q)) {
          return [{ folder_id: 12, workspace_id: 1, name: 'Dinner Ops', metadata: {}, ws_targets: { taxonomy_refresh_days: 7 } }];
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
      assert.equal(queries.filter((q) => /UPDATE tracked_keywords/i.test(q)).length, 1, 'Consolidated single batch UPDATE on tracked_keywords');
      assert.equal(queries.filter((q) => /UPDATE keyword_expansions/i.test(q)).length, 1, 'Consolidated single batch UPDATE on keyword_expansions');

      // P1-2 + P3-1: multi-folder finalize scopes per-folder processed & drops unverified legacy 0 search_volume
      const multiStamped = [];
      let syncedKwVol = Symbol('unset');
      const multiSql = createMockSql((q, vals) => {
        if (/FROM trends_cache/i.test(q) && /cache_kind = 'interest_taxonomy'/i.test(q)) {
          return [{ filter_key: 'legacy-zero', updated_at: new Date().toISOString(), payload: { mapped: true, interest_id: '98009', name: 'Legacy Zero', search_volume: 0, internal_search_count: 0 } }];
        }
        if (/UPDATE tracked_keywords/i.test(q)) {
          syncedKwVol = vals[0];
          return [{ id: 9 }];
        }
        if (/FROM keyword_folders kf/i.test(q)) {
          return [
            { folder_id: 12, workspace_id: 1, name: 'F12', metadata: {}, ws_targets: { taxonomy_refresh_days: 7 } },
            { folder_id: 13, workspace_id: 1, name: 'F13', metadata: {}, ws_targets: { taxonomy_refresh_days: 7 } }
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

      const sql = createMockSql((q) => {
        if (/FROM keyword_folder_items kfi JOIN tracked_keywords tk/i.test(q)) {
          return [{ id: 1, term: 'Active Keyword 15d' }];
        }
        if (/FROM keyword_expansions/i.test(q)) {
          return [{ term: 'Pivot Expansion 15d' }];
        }
        if (/FROM pin_tags WHERE slug_val/i.test(q)) {
          return [
            { slug: 'ann-pending-new', term: 'Ann Pending New', pin_count: 4, velocity_sum: 40, max_saves: 1200 },
            { slug: 'ann-mapped-15d', term: 'Ann Mapped 15d', pin_count: 5, velocity_sum: 50, max_saves: 1500 },
            { slug: 'ann-mapped-65d', term: 'Ann Mapped 65d', pin_count: 3, velocity_sum: 30, max_saves: 900 },
            { slug: 'ann-unmapped-45d', term: 'Ann Unmapped 45d', pin_count: 2, velocity_sum: 10, max_saves: 400 },
            { slug: 'ann-unmapped-70d', term: 'Ann Unmapped 70d', pin_count: 1, velocity_sum: 5, max_saves: 200 }
          ];
        }
        if (/FROM trends_cache/i.test(q) && /cache_kind\s*=\s*'interest_taxonomy'/i.test(q)) {
          return [
            { filter_key: 'active-keyword-15d', updated_at: daysAgoIso(15), payload: { mapped: true } },
            { filter_key: 'pivot-expansion-15d', updated_at: daysAgoIso(15), payload: { mapped: true } },
            { filter_key: 'ann-mapped-15d', updated_at: daysAgoIso(15), payload: { mapped: true } },
            { filter_key: 'ann-mapped-65d', updated_at: daysAgoIso(65), payload: { mapped: true } },
            { filter_key: 'ann-unmapped-45d', updated_at: daysAgoIso(45), payload: { mapped: false } },
            { filter_key: 'ann-unmapped-70d', updated_at: daysAgoIso(70), payload: { mapped: false } }
          ];
        }
        return [];
      });

      const scope = { kind: 'campaign', workspaceId: 1, folderId: 12, refreshDays: 7, annotationCooldownDays: 60, unmappedRetryDays: 30 };
      const res = await collectPriorityTermsForScope(sql, scope, { forceRefresh: false, limit: 100 });
      assert.deepEqual(res.due.map((c) => c.slug), [
        'active-keyword-15d', 'pivot-expansion-15d', 'ann-pending-new',
        'ann-mapped-65d', 'ann-unmapped-45d', 'ann-unmapped-70d'
      ], 'Active 7d terms, pending, 65d+ mapped & 45d+/70d+ unmapped (>30d) annotations must be due; 15d mapped stays cached');
      assert.equal(res.freshSkipped, 1);

      // forceRefresh bypasses 60d cooldown on all cached annotations
      const forced = await collectPriorityTermsForScope(sql, scope, { forceRefresh: true, limit: 100 });
      assert.equal(forced.due.length, 7);
      assert.equal(forced.freshSkipped, 0);
    });

    it('removes hidden 500-term cap on campaign_sync in both dispatchOrRunTaxonomySync and Stage-0 planner', async () => {
      const dispatchSql = createMockSql((q) => (
        /FROM workspace_settings/i.test(q) ? [{ workspace_id: 1, execution_mode: 'fleet', extraction_targets: { taxonomy_interactive_sync_limit: 500 } }] : []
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
        assert.equal(rAuto.payload.max_terms, null);
        assert.equal(dispatched[0].inputs.max_terms, '');
        assert.deepEqual(Object.keys(dispatched[0].inputs).sort(), ['folder_id', 'force_refresh', 'keyword_id', 'max_terms', 'mode', 'workspace_id']);

        const rExplicit = await dispatchOrRunTaxonomySync(dispatchSql, {
          mode: 'campaign_sync', workspaceId: 1, folderId: 12, body: { max_terms: 1200 },
          env: { GITHUB_TOKEN: 'ghp_test', GITHUB_REPOSITORY: 'owner/repo' }
        });
        assert.equal(rExplicit.status, 202);
        assert.equal(dispatched[1].inputs.max_terms, '1200');
      });

      // Stage-0 collectShardedGlobalDueTerms for campaign_sync plans > 500 terms (up to 5,000) when maxTerms is null
      const bigCampSql = createMockSql((q) => {
        if (/FROM keyword_folders kf/i.test(q)) {
          return [{ folder_id: 12, workspace_id: 1, name: 'Big Campaign', metadata: {}, ws_targets: { taxonomy_interactive_sync_limit: 500 } }];
        }
        if (/FROM pin_tags WHERE slug_val/i.test(q)) {
          return Array.from({ length: 650 }, (_, i) => ({ slug: `bulk-ann-${i}`, term: `Bulk Ann ${i}`, pin_count: 2, velocity_sum: 10, max_saves: 100 }));
        }
        return [];
      });
      const plan = await collectShardedGlobalDueTerms(bigCampSql, { mode: 'campaign_sync', workspaceId: 1, folderId: 12, maxTerms: null });
      assert.equal(plan.globalDueCount, 650, 'campaign_sync with blank maxTerms must NOT cap at 500');
    });
  });

  describe('51G. Deterministic withManagedCloudflaredTunnel Lifecycle (0 Orphan PIDs)', () => {
    it('skips spawn without CF_ACCESS_CLIENT_ID or when port is open, spawns securely, and escalates SIGTERM->SIGKILL on teardown', async () => {
      let spawnCount = 0;
      const noCf = await withManagedCloudflaredTunnel(async (ctx) => ctx, {
        env: {},
        spawnFn: () => { spawnCount += 1; throw new Error('must not spawn'); }
      });
      assert.deepEqual(noCf, { tunnelSpawned: false, reusedExisting: false, pid: null });
      assert.equal(spawnCount, 0);

      const reused = await withManagedCloudflaredTunnel(async (ctx) => ctx, {
        env: { CF_ACCESS_CLIENT_ID: 'cid', CF_ACCESS_CLIENT_SECRET: 'csec' },
        probePortFn: async () => true,
        spawnFn: () => { spawnCount += 1; throw new Error('must not spawn when already open'); }
      });
      assert.deepEqual(reused, { tunnelSpawned: false, reusedExisting: true, pid: null });
      assert.equal(spawnCount, 0);

      // Cold port -> spawns with env-only secrets, waits until ready, kills with SIGTERM cleanly
      const signals1 = [];
      let unrefCalled = false;
      let capturedSpawn = null;
      let probeCalls = 0;
      const fakeChild1 = Object.assign(new EventEmitter(), {
        pid: 42424,
        unref() { unrefCalled = true; },
        kill(sig) { signals1.push(sig); this.emit('exit', 0); }
      });
      const res1 = await withManagedCloudflaredTunnel(async (ctx) => ctx, {
        env: { CF_ACCESS_CLIENT_ID: 'cf-id-abc', CF_ACCESS_CLIENT_SECRET: 'cf-secret-xyz' },
        pidFile: null,
        pollIntervalMs: 10,
        killGraceMs: 40,
        probePortFn: async () => { probeCalls += 1; return probeCalls >= 2; },
        spawnFn: (bin, args, spawnOpts) => {
          capturedSpawn = { bin, args, env: spawnOpts.env };
          return fakeChild1;
        }
      });
      assert.deepEqual(res1, { tunnelSpawned: true, reusedExisting: false, pid: 42424 });
      assert.equal(unrefCalled, true);
      assert.equal(capturedSpawn.args.join(' ').includes('cf-secret-xyz'), false, 'Secrets must NEVER appear in CLI argv');
      assert.equal(capturedSpawn.env.TUNNEL_SERVICE_TOKEN_ID, 'cf-id-abc');
      assert.equal(capturedSpawn.env.TUNNEL_SERVICE_TOKEN_SECRET, 'cf-secret-xyz');
      assert.deepEqual(signals1, ['SIGTERM']);

      // Stubborn child ignoring SIGTERM + callback throws -> escalates SIGTERM -> SIGKILL in finally!
      const signals2 = [];
      let probeCalls2 = 0;
      const stubbornChild = Object.assign(new EventEmitter(), {
        pid: 52525,
        unref() {},
        kill(sig) { signals2.push(sig); }
      });
      await assert.rejects(
        () => withManagedCloudflaredTunnel(async () => { throw new Error('boom_in_db'); }, {
          env: { CF_ACCESS_CLIENT_ID: 'cf-id', CF_ACCESS_CLIENT_SECRET: 'cf-sec' },
          pidFile: null,
          pollIntervalMs: 10,
          killGraceMs: 30,
          probePortFn: async () => { probeCalls2 += 1; return probeCalls2 >= 2; },
          spawnFn: () => stubbornChild
        }),
        /boom_in_db/
      );
      assert.deepEqual(signals2, ['SIGTERM', 'SIGKILL'], 'Stubborn cloudflared child must be force-killed with SIGKILL');

      // Dual-mode VPS pass-through (VPS-2): DB_HOSTNAME without both CF_ACCESS_* secrets skips cloudflared completely
      let passThroughSpawns = 0;
      const resPass = await withManagedCloudflaredTunnel(async (ctx) => ctx, {
        env: { DB_HOSTNAME: 'db.hymum.com' }, pidFile: null,
        spawnFn: () => { passThroughSpawns += 1; throw new Error('must not spawn without CF_ACCESS credentials'); }
      });
      assert.deepEqual([resPass, passThroughSpawns], [{ tunnelSpawned: false, reusedExisting: false, pid: null }, 0]);

      // Both CF_ACCESS_* secrets + custom DB_HOSTNAME -> spawns authenticated cloudflared targeting custom host
      let customProbe = 0;
      let customSpawn = null;
      const customSignals = [];
      const customChild = Object.assign(new EventEmitter(), { pid: 62626, unref() {}, kill(sig) { customSignals.push(sig); this.emit('exit', 0); } });
      const resCustom = await withManagedCloudflaredTunnel(async (ctx) => ctx, {
        env: { CF_ACCESS_CLIENT_ID: 'cf-id-2', CF_ACCESS_CLIENT_SECRET: 'cf-sec-2', DB_HOSTNAME: 'pg-custom.example.com' },
        pidFile: null, pollIntervalMs: 10, killGraceMs: 40,
        probePortFn: async () => { customProbe += 1; return customProbe >= 2; },
        spawnFn: (bin, args, spawnOpts) => { customSpawn = { bin, args, env: spawnOpts.env }; return customChild; }
      });
      assert.deepEqual([resCustom, customSpawn.args.includes('pg-custom.example.com'), customSpawn.env.TUNNEL_SERVICE_TOKEN_ID, customSignals], [{ tunnelSpawned: true, reusedExisting: false, pid: 62626 }, true, 'cf-id-2', ['SIGTERM']]);
    });
  });
}
