/**
 * tests/57-v6-phase1-contracts.test.mjs
 *
 * Pure behavioral offline contract tests for PAE V6 Phase 1 Wave 1.0 & Wave 1.2 shared exports.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_VISUAL_ANNOTATION_TAGS,
  sanitizeVisualAnnotations
} from '../src/domain/pin-intelligence-titles.mjs';
import { SsrfBlockedError, safeExternalFetch, closeSafeExternalFetch } from '../src/lib/net-guard.mjs';
import {
  bumpWorkspaceScopeEpoch, getWorkspaceScopeEpoch, isStaleAgainstEpoch,
  getCacheEpochSnapshot, _resetCacheEpochsForTest
} from '../src/lib/cache-epochs.mjs';
import {
  crossoverCache, scopedTaxonomyCache, pulseMemoryCache,
  trendsCache, pinDossierCache, creatorIntelligenceCache,
  invalidateWorkspaceCaches, invalidateFolderCache, invalidateGlobalPulseCache
} from '../src/lib/cache-registry.mjs';
import { TtlSingleflightCache } from '../src/lib/ttl-cache.mjs';
import { getCachedOrFetch, invalidateWorkspaceEdgeCache } from '../src/http/security-and-response.mjs';
import { validateWorkflowChoiceInputs, dispatchGitHubWorkflow } from '../src/http/github-workflow.mjs';
import {
  POST_CRAWL_FANOUT_PATH,
  executePostCrawlFanout, schedulePostCrawlFanout, _resetFanoutBurstWindowForTest
} from '../src/modules/fanout/post-crawl-fanout.mjs';
import { probeCreatorsDue, probeDomainsDue, probeTaxonomyDue } from '../src/modules/fanout/fanout-due-probes.mjs';
import { isTaxonomyCandidateDue } from '../src/modules/fanout/taxonomy-due-policy.mjs';
import { collectShardedGlobalDueTerms } from '../src/modules/keywords/taxonomy-harvester-queries.mjs';
import { TEST_API_KEY, TEST_SHIELD_PIN, createMockSql, loginTestSession, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

describe('57. V6 Phase 1 Wave 1.0 & Wave 1.2 Shared Contracts', () => {
  it('1. enforces 9-tag MAX_VISUAL_ANNOTATION_TAGS default and invalid maxItems fallback', () => {
    assert.equal(MAX_VISUAL_ANNOTATION_TAGS, 9);
    const rawTags = Array.from({ length: 20 }, (_, i) => `Decor Tag ${i + 1}`);
    const sanitized = sanitizeVisualAnnotations(rawTags);
    assert.deepEqual([sanitized.length, sanitized[0], sanitized[8]], [9, 'Decor Tag 1', 'Decor Tag 9']);
    assert.deepEqual([
      sanitizeVisualAnnotations(rawTags, { maxItems: 0 }).length,
      sanitizeVisualAnnotations(rawTags, { maxItems: Number.NaN }).length,
      sanitizeVisualAnnotations(rawTags, { maxItems: 5 }).length
    ], [9, 9, 5]);
  });

  it('2. lazily creates default safe fetch agent and closes idempotently', async () => {
    await closeSafeExternalFetch();
    await assert.rejects(() => safeExternalFetch('http://127.0.0.1/ssrf-probe'), SsrfBlockedError);
    await closeSafeExternalFetch();
    await closeSafeExternalFetch();
    await assert.rejects(() => safeExternalFetch('http://127.0.0.1/ssrf-recreated'), SsrfBlockedError);
    await closeSafeExternalFetch();
  });

  it('3. advances monotonic per-(workspace, scope) cache epochs with strict isolation', async () => {
    _resetCacheEpochsForTest();
    assert.deepEqual([getWorkspaceScopeEpoch(1, 'keywords'), getWorkspaceScopeEpoch(2, 'keywords')], [0, 0]);
    bumpWorkspaceScopeEpoch(1, ['keywords']);
    assert.deepEqual([getWorkspaceScopeEpoch(1, 'keywords'), getWorkspaceScopeEpoch(1, 'folders'), getWorkspaceScopeEpoch(2, 'keywords')], [1, 0, 0]);

    crossoverCache.set('ws:1:folder:10', { ok: true });
    crossoverCache.set('ws:2:folder:10', { ok: true });
    invalidateFolderCache(10, 1);
    assert.equal(crossoverCache.get('ws:1:folder:10'), undefined);
    assert.deepEqual(crossoverCache.get('ws:2:folder:10'), { ok: true });
    assert.deepEqual([getWorkspaceScopeEpoch(1, 'folders'), getWorkspaceScopeEpoch(2, 'folders')], [1, 0]);

    pulseMemoryCache.set('ws:2:pulse:9:top', { ok: true });
    await invalidateGlobalPulseCache(2, 9);
    assert.equal(pulseMemoryCache.get('ws:2:pulse:9:top'), undefined);
    assert.deepEqual([getWorkspaceScopeEpoch(2, 'pulse'), getWorkspaceScopeEpoch(1, 'pulse')], [1, 0]);

    invalidateWorkspaceCaches(1);
    assert.deepEqual([getWorkspaceScopeEpoch(1, 'keywords'), getWorkspaceScopeEpoch(1, 'pins'), getWorkspaceScopeEpoch(2, 'keywords')], [2, 1, 0]);
    bumpWorkspaceScopeEpoch(null, ['pins']);
    assert.deepEqual([getWorkspaceScopeEpoch(1, 'pins'), getWorkspaceScopeEpoch(2, 'pins')], [2, 1]);

    const snap = getCacheEpochSnapshot(1);
    assert.deepEqual([snap.workspace_id, snap.scopes.keywords, snap.scopes.pins], [1, 2, 2]);
    assert.ok(snap.all >= 3);
    _resetCacheEpochsForTest();
  });

  it('4. executes post-crawl fan-out sync flush and safeWaitUntil scheduling', async () => {
    _resetCacheEpochsForTest();
    _resetFanoutBurstWindowForTest();
    assert.equal(POST_CRAWL_FANOUT_PATH, '/api/cache/post-crawl-fanout');

    crossoverCache.set('ws:7:folder:12', { cached: 1 });
    const execRes = await executePostCrawlFanout({ workspaceId: 7, folderId: 12, source: 'unit', scopes: ['folders'] });
    assert.deepEqual([execRes.success, execRes.flushed, execRes.workspace_id, execRes.folder_id], [true, true, 7, 12]);
    assert.deepEqual(execRes.dispatched, {});
    assert.equal(crossoverCache.get('ws:7:folder:12'), undefined);
    assert.ok(execRes.epochs.scopes.folders >= 1);

    crossoverCache.set('ws:8:folder:44', { cached: 2 });
    const pending = [];
    const sched = schedulePostCrawlFanout({ ctx: { waitUntil: (p) => pending.push(p) }, workspaceId: 8, folderId: 44, source: 'unit_sched' });
    assert.deepEqual([sched.scheduled, sched.flushed, pending.length], [true, true, 1]);
    assert.equal(crossoverCache.get('ws:8:folder:44'), undefined);
    await Promise.all(pending);
    _resetFanoutBurstWindowForTest();
    _resetCacheEpochsForTest();
  });

  it('5. [1A] defers sync pre-flush when workspaceId is null for tenant-scoped fan-out and allows explicit global', async () => {
    _resetCacheEpochsForTest();
    _resetFanoutBurstWindowForTest();
    crossoverCache.set('ws:1:folder:10', { ws: 1 });
    crossoverCache.set('ws:2:folder:20', { ws: 2 });

    const pending = [];
    const folderSql = async (strings, ...values) => (strings.join('?').includes('keyword_folders') && values[0] === 10 ? [{ workspace_id: 1 }] : []);
    const sched = schedulePostCrawlFanout({ sql: folderSql, ctx: { waitUntil: (p) => pending.push(p) }, workspaceId: null, folderId: 10, scopes: ['folders'] });
    assert.deepEqual([sched.scheduled, sched.flushed, sched.epochs, pending.length], [true, false, null, 1]);
    assert.deepEqual([crossoverCache.get('ws:1:folder:10'), crossoverCache.get('ws:2:folder:20')], [{ ws: 1 }, { ws: 2 }]);
    assert.deepEqual([getWorkspaceScopeEpoch(1, 'folders'), getWorkspaceScopeEpoch(2, 'folders')], [0, 0]);
    await Promise.all(pending);
    assert.equal(crossoverCache.get('ws:1:folder:10'), undefined);
    assert.deepEqual(crossoverCache.get('ws:2:folder:20'), { ws: 2 });
    assert.ok(getWorkspaceScopeEpoch(1, 'folders') >= 1 && getWorkspaceScopeEpoch(2, 'folders') === 0);

    scopedTaxonomyCache.set('ws:1:kw:55:tax', { ws: 1 });
    scopedTaxonomyCache.set('ws:2:kw:55:tax', { ws: 2 });
    const kwPending = [];
    const kwSql = async (strings, ...values) => (strings.join('?').includes('workspace_keywords') && values[0] === 55 ? [{ workspace_id: 1 }] : []);
    const kwSched = schedulePostCrawlFanout({ sql: kwSql, ctx: { waitUntil: (p) => kwPending.push(p) }, workspaceId: null, keywordId: 55, scopes: ['keywords'] });
    assert.deepEqual([kwSched.scheduled, kwSched.flushed, kwSched.epochs, kwPending.length], [true, false, null, 1]);
    assert.deepEqual([scopedTaxonomyCache.get('ws:1:kw:55:tax'), scopedTaxonomyCache.get('ws:2:kw:55:tax')], [{ ws: 1 }, { ws: 2 }]);
    await Promise.all(kwPending);
    assert.equal(scopedTaxonomyCache.get('ws:1:kw:55:tax'), undefined);
    assert.deepEqual(scopedTaxonomyCache.get('ws:2:kw:55:tax'), { ws: 2 });
    assert.ok(getWorkspaceScopeEpoch(1, 'keywords') >= 1 && getWorkspaceScopeEpoch(2, 'keywords') === 0);

    crossoverCache.set('ws:1:folder:10', { ws: 1 });
    const globalPending = [];
    const globalSched = schedulePostCrawlFanout({ ctx: { waitUntil: (p) => globalPending.push(p) }, workspaceId: null, folderId: null, keywordId: null, scopes: ['folders'] });
    assert.deepEqual([globalSched.scheduled, globalSched.flushed], [true, true]);
    assert.deepEqual([crossoverCache.get('ws:1:folder:10'), crossoverCache.get('ws:2:folder:20')], [undefined, undefined]);
    await Promise.all(globalPending);
    scopedTaxonomyCache.delete('ws:2:kw:55:tax');
    _resetFanoutBurstWindowForTest();
    _resetCacheEpochsForTest();
  });

  it('6. [1B] flushes all owners of shared keyword_id and avoids global wipe on unmatched entities', async () => {
    _resetCacheEpochsForTest();
    _resetFanoutBurstWindowForTest();
    scopedTaxonomyCache.set('ws:1:kw:77:tax', { ws: 1 });
    scopedTaxonomyCache.set('ws:2:kw:77:tax', { ws: 2 });
    scopedTaxonomyCache.set('ws:3:kw:77:tax', { ws: 3 });
    crossoverCache.set('ws:3:folder:99', { ws: 3 });

    const seenQueries = [];
    const sharedKwSql = async (strings, ...values) => {
      const q = strings.join('?');
      seenQueries.push({ q, values });
      if (q.includes('workspace_keywords') && values[0] === 77) return [{ workspace_id: 2 }, { workspace_id: 1 }];
      if (q.includes('workspace_keywords') && values[0] === 88) return [{ workspace_id: 4 }];
      return [];
    };

    const multiRes = await executePostCrawlFanout({ sql: sharedKwSql, workspaceId: null, keywordId: 77, scopes: ['keywords'] });
    assert.deepEqual([multiRes.flushed, multiRes.workspace_id, multiRes.workspace_ids], [true, null, [1, 2]]);
    assert.ok(seenQueries[0].q.includes('SELECT DISTINCT workspace_id FROM workspace_keywords') && seenQueries[0].q.includes('ORDER BY workspace_id ASC'));
    assert.deepEqual([scopedTaxonomyCache.get('ws:1:kw:77:tax'), scopedTaxonomyCache.get('ws:2:kw:77:tax')], [undefined, undefined]);
    assert.deepEqual([scopedTaxonomyCache.get('ws:3:kw:77:tax'), crossoverCache.get('ws:3:folder:99')], [{ ws: 3 }, { ws: 3 }]);
    assert.ok(multiRes.epochs[1].scopes.keywords >= 1 && multiRes.epochs[2].scopes.keywords >= 1 && getWorkspaceScopeEpoch(3, 'keywords') === 0);

    const singleRes = await executePostCrawlFanout({ sql: sharedKwSql, workspaceId: null, keywordId: 88, scopes: ['keywords'] });
    assert.deepEqual([singleRes.flushed, singleRes.workspace_id, singleRes.workspace_ids, singleRes.epochs.workspace_id], [true, 4, [4], 4]);

    const [beforeWs3All, beforeGlobalAll] = [getWorkspaceScopeEpoch(3, 'all'), getWorkspaceScopeEpoch(null, 'all')];
    for (const r of [
      await executePostCrawlFanout({ sql: sharedKwSql, workspaceId: null, folderId: 9999 }),
      await executePostCrawlFanout({ sql: sharedKwSql, workspaceId: null, keywordId: 9999 }),
      await executePostCrawlFanout({ sql: null, workspaceId: null, folderId: 9999 })
    ]) {
      assert.deepEqual([r.success, r.flushed, r.workspace_id, r.epochs, r.workspace_ids], [true, false, null, null, []]);
    }
    assert.deepEqual([scopedTaxonomyCache.get('ws:3:kw:77:tax'), crossoverCache.get('ws:3:folder:99')], [{ ws: 3 }, { ws: 3 }]);
    assert.deepEqual([getWorkspaceScopeEpoch(3, 'all'), getWorkspaceScopeEpoch(null, 'all')], [beforeWs3All, beforeGlobalAll]);
    scopedTaxonomyCache.delete('ws:3:kw:77:tax');
    crossoverCache.delete('ws:3:folder:99');
    _resetFanoutBurstWindowForTest();
    _resetCacheEpochsForTest();
  });

  it('7. [1C] rethrows SQL resolution errors instead of swallowing into a global cache wipe', async () => {
    _resetCacheEpochsForTest();
    _resetFanoutBurstWindowForTest();
    crossoverCache.set('ws:1:folder:11', { ws: 1 });
    crossoverCache.set('ws:2:folder:22', { ws: 2 });
    const pgErr = Object.assign(new Error('relation "workspace_keywords" does not exist'), { code: '42P01' });
    const failingSql = async () => { throw pgErr; };
    await assert.rejects(() => executePostCrawlFanout({ sql: failingSql, workspaceId: null, keywordId: 42 }), (e) => e === pgErr && e.code === '42P01');
    await assert.rejects(() => executePostCrawlFanout({ sql: failingSql, workspaceId: null, folderId: 11 }), (e) => e === pgErr);
    assert.deepEqual([crossoverCache.get('ws:1:folder:11'), crossoverCache.get('ws:2:folder:22')], [{ ws: 1 }, { ws: 2 }]);
    assert.deepEqual([getWorkspaceScopeEpoch(1, 'all'), getWorkspaceScopeEpoch(2, 'all'), getWorkspaceScopeEpoch(null, 'all')], [0, 0, 0]);
    crossoverCache.delete('ws:1:folder:11');
    crossoverCache.delete('ws:2:folder:22');
    _resetFanoutBurstWindowForTest();
    _resetCacheEpochsForTest();
  });

  it('8. [2A] preserves strictly monotonic epochs across workspace and scope capacity evictions', () => {
    _resetCacheEpochsForTest();
    for (let i = 0; i < 5; i += 1) bumpWorkspaceScopeEpoch(1, ['keywords']);
    assert.deepEqual([getWorkspaceScopeEpoch(1, 'keywords'), getWorkspaceScopeEpoch(1, 'all')], [5, 5]);
    for (let wid = 2; wid <= 505; wid += 1) bumpWorkspaceScopeEpoch(wid, ['keywords']);
    assert.ok(getWorkspaceScopeEpoch(1, 'keywords') >= 5 && getWorkspaceScopeEpoch(1, 'all') >= 5);
    bumpWorkspaceScopeEpoch(1, ['keywords']);
    assert.ok(getWorkspaceScopeEpoch(1, 'keywords') > 5 && getWorkspaceScopeEpoch(1, 'all') > 5);

    _resetCacheEpochsForTest();
    for (let i = 0; i < 4; i += 1) bumpWorkspaceScopeEpoch(1, null);
    for (let wid = 2; wid <= 505; wid += 1) bumpWorkspaceScopeEpoch(wid, null);
    assert.ok(getWorkspaceScopeEpoch(1, 'folders') >= 4);
    bumpWorkspaceScopeEpoch(1, null);
    assert.ok(getWorkspaceScopeEpoch(1, 'folders') >= 5);

    _resetCacheEpochsForTest();
    for (let i = 0; i < 4; i += 1) bumpWorkspaceScopeEpoch(1, ['scope_0']);
    for (let i = 1; i <= 70; i += 1) bumpWorkspaceScopeEpoch(1, [`scope_${i}`]);
    assert.ok(getWorkspaceScopeEpoch(1, 'scope_0') >= 4);
    assert.deepEqual([getWorkspaceScopeEpoch(2, 'scope_0'), getWorkspaceScopeEpoch(2, 'all')], [0, 0]);
    bumpWorkspaceScopeEpoch(1, ['scope_0']);
    assert.ok(getWorkspaceScopeEpoch(1, 'scope_0') >= 5);

    _resetCacheEpochsForTest();
    for (let i = 0; i < 3; i += 1) bumpWorkspaceScopeEpoch(null, ['gscope_0']);
    for (let i = 1; i <= 70; i += 1) bumpWorkspaceScopeEpoch(null, [`gscope_${i}`]);
    assert.ok(getWorkspaceScopeEpoch(null, 'gscope_0') >= 3 && getWorkspaceScopeEpoch(1, 'gscope_0') >= 3);
    bumpWorkspaceScopeEpoch(null, ['gscope_0']);
    assert.ok(getWorkspaceScopeEpoch(null, 'gscope_0') >= 4);
    _resetCacheEpochsForTest();
    assert.deepEqual([getWorkspaceScopeEpoch(1, 'keywords'), getWorkspaceScopeEpoch(1, 'all'), getWorkspaceScopeEpoch(null, 'gscope_0')], [0, 0, 0]);
  });

  it('9. [2B] folds matched cache entry.scope into epoch bump without widening cache eviction', () => {
    _resetCacheEpochsForTest();
    crossoverCache.set('ws:1:folder:10', { cached: 1 });
    crossoverCache.set('ws:2:folder:10', { cached: 2 });
    scopedTaxonomyCache.set('ws:1:folder:10:tax', { tax: 1 });

    const res = invalidateWorkspaceCaches(1, { scopes: ['crossoverCache'] });
    assert.deepEqual(res.evicted_caches, ['crossoverCache']);
    assert.equal(crossoverCache.get('ws:1:folder:10'), undefined);
    assert.deepEqual([scopedTaxonomyCache.get('ws:1:folder:10:tax'), crossoverCache.get('ws:2:folder:10')], [{ tax: 1 }, { cached: 2 }]);
    assert.deepEqual([getWorkspaceScopeEpoch(1, 'folders'), getWorkspaceScopeEpoch(1, 'crossoverCache'), getWorkspaceScopeEpoch(2, 'folders')], [1, 1, 0]);

    invalidateWorkspaceCaches(1, { scopes: ['crossoverCache', 'scopedTaxonomyCache'] });
    assert.equal(getWorkspaceScopeEpoch(1, 'folders'), 2);
    assert.equal(scopedTaxonomyCache.get('ws:1:folder:10:tax'), undefined);
    crossoverCache.delete('ws:2:folder:10');
    _resetCacheEpochsForTest();
  });

  it('10. [W1.2] enforces cache-epoch write-guards on TtlSingleflightCache, invalidates newborn/watchlist/taxonomy edge prefixes, and bumps /api/cache/invalidate scopes', async () => {
    _resetCacheEpochsForTest();
    let edgeHits = 0;
    for (const prefix of ['newborn:list', 'watchlist:items', 'taxonomy:tree']) {
      await getCachedOrFetch(`ws:1:${prefix}`, async () => ({ v: ++edgeHits }), 60_000, 60_000);
      await invalidateWorkspaceEdgeCache(1, prefix);
      await getCachedOrFetch(`ws:1:${prefix}`, async () => ({ v: ++edgeHits }), 60_000, 60_000);
    }
    assert.equal(edgeHits, 6);
    await invalidateWorkspaceEdgeCache(3, 'newborn');

    scopedTaxonomyCache.set('ws:1:folder:5:tax', { ws: 1 });
    scopedTaxonomyCache.set('ws:2:folder:5:tax', { ws: 2 });
    scopedTaxonomyCache.set('ws:1:kw:9:tax', { ws: 1 });
    pinDossierCache.set('ws:1:pin:123', { ws: 1 });
    trendsCache.set('global_term', { v: 1 });
    invalidateWorkspaceCaches(1, { scopes: ['taxonomy'] });
    assert.deepEqual([
      scopedTaxonomyCache.get('ws:1:folder:5:tax'), scopedTaxonomyCache.get('ws:1:kw:9:tax'),
      pinDossierCache.get('ws:1:pin:123'), trendsCache.get('global_term')
    ], [undefined, undefined, undefined, undefined]);
    assert.deepEqual(scopedTaxonomyCache.get('ws:2:folder:5:tax'), { ws: 2 });

    creatorIntelligenceCache.set('ws:1:creator:chef', { ws: 1 });
    pinDossierCache.set('ws:1:pin:456', { ws: 1 });
    invalidateWorkspaceCaches(1, { scopes: ['watchlist'] });
    assert.deepEqual([creatorIntelligenceCache.get('ws:1:creator:chef'), pinDossierCache.get('ws:1:pin:456')], [undefined, undefined]);

    const guarded = new TtlSingleflightCache({ maxEntries: 20, scope: 'keywords' });
    const preEpoch = getWorkspaceScopeEpoch(1, 'keywords');
    assert.equal(isStaleAgainstEpoch(1, 'keywords', preEpoch), false);
    const staleVal = await guarded.getOrLoad('ws:1:kw:7', async () => {
      bumpWorkspaceScopeEpoch(1, ['keywords']);
      return { fresh_for_caller: true };
    });
    assert.deepEqual(staleVal, { fresh_for_caller: true });
    assert.equal(guarded.get('ws:1:kw:7'), undefined, 'Pre-invalidation loader must NOT write stale data into cache');
    assert.equal(isStaleAgainstEpoch(1, 'keywords', preEpoch), true);
    assert.equal(guarded.set('ws:1:kw:7', { stale: 1 }, { expectedEpoch: preEpoch }), null);

    const ws2Val = await guarded.getOrLoad('ws:2:kw:7', async () => { bumpWorkspaceScopeEpoch(1, ['keywords']); return { ws2: true }; });
    assert.deepEqual([ws2Val, guarded.get('ws:2:kw:7')], [{ ws2: true }, { ws2: true }]);

    const app = await createPooledTestApp({ sql: null });
    try {
      const beforeTax = getWorkspaceScopeEpoch(1, 'taxonomy');
      const res = await app.inject({
        method: 'POST', url: '/api/cache/invalidate',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
        payload: { scope: 'taxonomy', event: 'taxonomy_harvester' }
      });
      assert.equal(res.statusCode, 200);
      assert.ok(getWorkspaceScopeEpoch(1, 'taxonomy') > beforeTax && getWorkspaceScopeEpoch(2, 'taxonomy') === 0);
    } finally {
      await app.close();
      scopedTaxonomyCache.delete('ws:2:folder:5:tax');
      _resetCacheEpochsForTest();
    }
  });

  it('11. [W1.2] validates all 7 operational workflow contracts, fan-out route/coalescing/probes, and /api/health HTTP idle tracking', async () => {
    _resetCacheEpochsForTest();
    _resetFanoutBurstWindowForTest();
    for (const [wf, key, choices] of [
      ['creator-profile-metrics.yml', 'mode', ['due_only', 'workspace_sync', 'force_all']],
      ['domain-intelligence.yml', 'mode', ['full', 'whois', 'ads_txt', 'rollup']],
      ['taxonomy-harvester.yml', 'trigger_source', ['manual', 'fanout', 'cron']]
    ]) {
      for (const c of choices) assert.equal(validateWorkflowChoiceInputs(wf, { [key]: c }).ok, true);
    }

    const envGh = { GITHUB_TOKEN: 'ghp_test_w12_token', GITHUB_REPOSITORY: 'owner/repo' };
    await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
      assert.equal((await dispatchGitHubWorkflow(envGh, { workflowFile: 'creator-profile-metrics.yml', inputs: { mode: 'due_only', workspace_id: '1', folder_id: '5', force_refresh: 'false', skip_wakeup: 'true', trigger_source: 'fanout' } })).ok, true);
      assert.equal((await dispatchGitHubWorkflow(envGh, { workflowFile: 'domain-intelligence.yml', inputs: { mode: 'full', workspace_id: '1', folder_id: '5', max_limit: '100', force_refresh: 'false', skip_wakeup: 'true', trigger_source: 'fanout' } })).ok, true);
      assert.equal((await dispatchGitHubWorkflow(envGh, { workflowFile: 'taxonomy-harvester.yml', inputs: { mode: 'campaign_sync', workspace_id: '1', folder_id: '5', keyword_id: '', cluster_id: '', country: '', force_refresh: 'false', skip_wakeup: 'true', trigger_source: 'fanout' } })).ok, true);
      assert.equal((await dispatchGitHubWorkflow(envGh, { workflowFile: 'creator-profile-metrics.yml', inputs: { mode: 'due_only', bad_input: '1' } })).ok, false);
    });

    const probeSql = createMockSql(() => [{ has_due: false }]);
    await probeCreatorsDue(probeSql, { workspaceId: 1 });
    await probeDomainsDue(probeSql, { workspaceId: 1 });
    await probeTaxonomyDue(probeSql, { workspaceId: 1 });
    const creatorQ = probeSql.calls.find((c) => /folder_competitor_items/i.test(c.sql))?.sql || '';
    const domainQ = probeSql.calls.find((c) => /folder_pinned_domains/i.test(c.sql))?.sql || '';
    const taxSqlCalls = probeSql.calls.filter((c) => /pinterest_interest_taxonomy/i.test(c.sql)).map((c) => c.sql).join('\n');
    assert.ok(probeSql.calls.some((c) => /FROM system_settings/i.test(c.sql)), 'Prong 1 probe must read system_settings when cap is omitted');
    assert.ok(creatorQ && domainQ && taxSqlCalls, 'Expected Prong 1/2/3 probe SQL calls');
    assert.equal(creatorQ.includes('candidate_graph_nodes'), false, 'Prong 1 probe must exclude candidate_graph_nodes');
    assert.match(creatorQ, /profile_metrics_attempted_at[\s\S]*60 minutes/i);
    assert.equal(creatorQ.includes('make_interval(hours'), false, 'Default enforceDailyFreshnessCap=false must omit 20h cap');
    assert.equal(creatorQ.includes("INTERVAL '6 hours'"), false, 'Prong 1 probe must not use mismatched 6h window');
    const capTrueSql = createMockSql((q) => (/FROM system_settings/i.test(q) ? [{ overnight_stages: { enforce_daily_freshness_cap: true }, updated_at: null }] : [{ has_due: false }]));
    await probeCreatorsDue(capTrueSql, { workspaceId: 1 });
    const creatorCapTrueQ = capTrueSql.calls.find((c) => /folder_competitor_items/i.test(c.sql))?.sql || '';
    assert.match(creatorCapTrueQ, /profile_metrics_attempted_at[\s\S]*60 minutes[\s\S]*make_interval\(hours/i);
    const capOptSql = createMockSql(() => [{ has_due: false }]);
    await probeCreatorsDue(capOptSql, { workspaceId: 1, enforceDailyFreshnessCap: true });
    assert.equal(capOptSql.calls.length, 1, 'Explicit enforceDailyFreshnessCap boolean should skip extra system_settings query');
    assert.match(capOptSql.calls[0].sql, /profile_metrics_attempted_at[\s\S]*60 minutes[\s\S]*make_interval\(hours/i);
    assert.match(domainQ, /whois_checked_at[\s\S]*24 hours[\s\S]*ads_checked_at[\s\S]*24 hours/i);
    assert.equal(domainQ.includes("INTERVAL '7 days'"), false, 'Prong 2 probe must not use legacy 7d ads retry window');
    assert.equal(domainQ.includes("INTERVAL '14 days'"), true, 'Prong 2 probe must keep 14d resolved ads.txt refresh cycle');
    assert.match(taxSqlCalls, /ELSE s\.eff_days END\)::double precision \* 77760\.0[\s\S]*FROM ann_slugs a/i);

    const manualTaxSql = createMockSql((q) => (/FROM workspace_settings/i.test(q) ? [{ taxonomy_refresh_days: 0, taxonomy_scope_include_related: true }] : []));
    const manualRes = await probeTaxonomyDue(manualTaxSql, { workspaceId: 1 });
    assert.deepEqual([manualRes.has_due, manualRes.reason], [false, 'manual_policy']);

    let hiJitterSlug = '';
    const age62d = new Date(Date.now() - (62 * 86_400_000)).toISOString();
    for (let i = 0; i < 200; i += 1) {
      const s = `jitter-probe-${i}`;
      if (!isTaxonomyCandidateDue({ updatedAt: age62d, mapped: true, slug: s, refreshDays: 60, unmappedRetryDays: 30, applyJitter: true })) { hiJitterSlug = s; break; }
    }
    assert.ok(hiJitterSlug, 'Must find a slug with deterministic jitterFactor > 1.033');
    const jitterTaxSql = createMockSql((q) => {
      if (/FROM workspace_settings/i.test(q)) return [{ taxonomy_refresh_days: 7, taxonomy_scope_include_related: true }];
      if (/FROM keyword_folders/i.test(q)) return [];
      if (/FROM slugged s/i.test(q)) return [{ kind: 'ann', scope_key: 0, slug: hiJitterSlug, updated_at: age62d, is_mapped: true }];
      return [];
    });
    assert.deepEqual(await probeTaxonomyDue(jitterTaxSql, { workspaceId: 1 }), { due: 0, has_due: false, reason: 'fresh' });

    let fakeNow = 1_700_000_000_000;
    const dispatched = [];
    const dispatchStub = async (_e, opts) => { dispatched.push(opts); return { ok: true, status: 204 }; };
    const r1 = await executePostCrawlFanout({ sql: async () => [{ has_due: true }], env: envGh, workspaceId: 3, folderId: 9, source: 'keyword_fleet', dispatchWorkflowFn: dispatchStub, nowFn: () => fakeNow });
    assert.deepEqual([r1.flushed, r1.due_probes_skipped, dispatched.length], [true, null, 3]);
    assert.deepEqual(
      dispatched.map((d) => [d.workflowFile, d.inputs.mode, 'skip_wakeup' in d.inputs, d.inputs.trigger_source]).sort((a, b) => a[0].localeCompare(b[0])),
      [
        ['creator-profile-metrics.yml', 'due_only', false, 'fanout'],
        ['domain-intelligence.yml', 'full', false, 'fanout'],
        ['taxonomy-harvester.yml', 'campaign_sync', false, 'fanout']
      ]
    );
    fakeNow += 5_000;
    const r2 = await executePostCrawlFanout({ sql: async () => [{ has_due: true }], env: envGh, workspaceId: 3, folderId: 9, source: 'keyword_fleet', dispatchWorkflowFn: dispatchStub, nowFn: () => fakeNow });
    assert.deepEqual([r2.dispatched.creators.coalesced, r2.dispatched.domains.coalesced, r2.dispatched.taxonomy.coalesced, dispatched.length], [true, true, true, 3]);

    let clockMs = 1_700_000_000_000;
    const app = await createPooledTestApp({ sql: null, env: { ACTIVITY_NOW_FN: () => clockMs } });
    try {
      const sess = await loginTestSession(app, { pin: TEST_SHIELD_PIN, remoteAddress: '198.51.100.57' });
      const sessRes = await app.inject({ method: 'POST', url: POST_CRAWL_FANOUT_PATH, headers: { host: 'app.hymum.com', origin: 'https://app.hymum.com', 'sec-fetch-site': 'same-origin', cookie: sess.cookie, 'x-pae-csrf': sess.csrfToken, 'content-type': 'application/json' }, payload: { workspace_id: 1 } });
      assert.equal(sessRes.statusCode, 403);
      assert.equal((await app.inject({ method: 'POST', url: POST_CRAWL_FANOUT_PATH, headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' }, payload: { workspace_id: -5 } })).statusCode, 400);
      const offRes = await app.inject({ method: 'POST', url: POST_CRAWL_FANOUT_PATH, headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' }, payload: { workspace_id: 1, source: 'offline_test' } });
      assert.deepEqual([offRes.statusCode, offRes.json().due_probes_skipped], [200, 'db_unavailable']);
      clockMs += 130_000;
      const h1 = (await app.inject({ method: 'GET', url: '/api/health', headers: { 'x-api-key': TEST_API_KEY } })).json();
      assert.ok(h1.active_http_requests === 0 && h1.seconds_since_last_request >= 130);
      clockMs += 10_000;
      const h2 = (await app.inject({ method: 'GET', url: '/api/health', headers: { 'x-api-key': TEST_API_KEY } })).json();
      assert.ok(h2.seconds_since_last_request >= 140, '/api/health polling must never reset seconds_since_last_request');
    } finally {
      await app.close();
      _resetFanoutBurstWindowForTest();
      _resetCacheEpochsForTest();
    }
  });

  it('12. [W1.2] enforces 1-to-1 Prong 3 fanout jitter, minAnnotationPins, and refreshDays=0 parity vs manual sync across all 3 modes', async () => {
    const age161h = new Date(Date.now() - (161 * 3_600_000)).toISOString();
    const makeParitySql = (wsTargets) => createMockSql((q, vals) => {
      if (/FROM candidate_totals ct/i.test(q)) {
        const rawSpecs = vals[0]?.value ?? vals[0];
        const specs = typeof rawSpecs === 'string' ? JSON.parse(rawSpecs) : (Array.isArray(rawSpecs) ? rawSpecs : []);
        const minPins = Math.min(...specs.map((s) => Number(s.min_annotation_pins) || 1));
        const rDays = specs[0]?.refresh_days ?? 7;
        const rows = [
          {
            total_candidates: minPins <= 1 ? 2 : 1, slug: 'autumn-porch-probe-1', term: 'autumn porch probe 1', tier: 1,
            workspace_id: 1, folder_ids: [11], keyword_id: 42, refresh_days: rDays, ann_mapped_days: rDays === 0 ? 0 : 60,
            annotation_cooldown_days: 60, unmapped_retry_days: 30, pin_count: 0, velocity_sum: 0, max_saves: 0,
            pit_mapped: true, pit_updated_at: age161h
          }
        ];
        if (minPins <= 1) {
          rows.push({
            total_candidates: 2, slug: 'one-pin-tag', term: 'one pin tag', tier: 4,
            workspace_id: 1, folder_ids: [11], keyword_id: null, refresh_days: rDays, ann_mapped_days: rDays === 0 ? 0 : 60,
            annotation_cooldown_days: 60, unmapped_retry_days: 30, pin_count: 1, velocity_sum: 5, max_saves: 100,
            pit_mapped: null, pit_updated_at: null
          });
        }
        return rows;
      }
      if (/FROM workspace_settings/i.test(q) && !/FROM keyword_folders/i.test(q) && !/FROM tracked_keywords/i.test(q) && !/FROM workspaces/i.test(q)) return [{ ...wsTargets }];
      if (/FROM tracked_keywords tk LEFT JOIN workspace_keywords/i.test(q)) return [{ keyword_id: 42, keyword: 'autumn porch probe 1', workspace_id: 1, ...wsTargets, folder_meta: {} }];
      if (/FROM keyword_folders kf/i.test(q)) return [{ folder_id: 11, workspace_id: 1, name: 'Fall', metadata: {}, folder_meta: {}, ...wsTargets }];
      if (/FROM workspaces w/i.test(q)) return [{ workspace_id: 1, ...wsTargets, folder_meta: {} }];
      if (/FROM slugged s/i.test(q)) return [{ slug: 'autumn-porch-probe-1', eff_days: 7, updated_at: age161h, is_mapped: true }];
      return [];
    });

    const activeSql = makeParitySql({ taxonomy_refresh_days: 7, taxonomy_min_annotation_pins: 2 });
    const probeWs = await probeTaxonomyDue(activeSql, { workspaceId: 1 });
    const wsFanout = await collectShardedGlobalDueTerms(activeSql, { mode: 'workspace_sync', workspaceId: 1, triggerSource: 'fanout' });
    const campFanout = await collectShardedGlobalDueTerms(activeSql, { mode: 'campaign_sync', workspaceId: 1, folderId: 11, triggerSource: 'fanout' });
    const kwFanout = await collectShardedGlobalDueTerms(activeSql, { mode: 'keyword_sync', workspaceId: 1, keywordId: 42, triggerSource: 'fanout' });
    const wsManual = await collectShardedGlobalDueTerms(activeSql, { mode: 'workspace_sync', workspaceId: 1, triggerSource: 'manual' });
    assert.deepEqual([probeWs.has_due, wsFanout.globalDueCount, campFanout.globalDueCount, kwFanout.globalDueCount], [true, 2, 2, 2]);
    assert.deepEqual(wsFanout.shardDue.map((x) => x.slug), ['autumn-porch-probe-1', 'one-pin-tag'], 'fanout applies jitter and uses internalized minAnnotationPins=1');
    assert.deepEqual([wsManual.globalDueCount, wsManual.freshSkipped, wsManual.shardDue.map((x) => x.slug)], [1, 1, ['one-pin-tag']], 'manual sync keeps applyJitter=false and minAnnotationPins=1');

    const manualPolicySql = makeParitySql({ taxonomy_refresh_days: 0 });
    const mWs = await collectShardedGlobalDueTerms(manualPolicySql, { mode: 'workspace_sync', workspaceId: 1, triggerSource: 'fanout' });
    const mCamp = await collectShardedGlobalDueTerms(manualPolicySql, { mode: 'campaign_sync', workspaceId: 1, folderId: 11, triggerSource: 'fanout' });
    const mKw = await collectShardedGlobalDueTerms(manualPolicySql, { mode: 'keyword_sync', workspaceId: 1, keywordId: 42, triggerSource: 'fanout' });
    const mCampUi = await collectShardedGlobalDueTerms(manualPolicySql, { mode: 'campaign_sync', workspaceId: 1, folderId: 11, triggerSource: 'manual' });
    assert.deepEqual([mWs.globalDueCount, mCamp.globalDueCount, mCamp.skippedManual, mKw.globalDueCount, mKw.skippedManual], [0, 0, 1, 0, 1]);
    assert.equal(mCampUi.scopes.length, 1, 'manual UI campaign_sync must keep refreshDays=0 scope active');
  });
});
