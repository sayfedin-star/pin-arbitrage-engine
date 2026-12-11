/**
 * tests/57-v6-phase1-contracts.test.mjs
 *
 * Pure behavioral offline contract tests for PAE V6 Phase 1 Wave 1.0 shared exports.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { MAX_VISUAL_ANNOTATION_TAGS, sanitizeVisualAnnotations } from '../src/domain/pin-intelligence.mjs';
import { SsrfBlockedError, safeExternalFetch, closeSafeExternalFetch } from '../src/lib/net-guard.mjs';
import {
  crossoverCache, campaignTaxonomyCache, keywordTaxonomyCache, pulseMemoryCache,
  invalidateWorkspaceCaches, invalidateFolderCache, invalidateGlobalPulseCache,
  bumpWorkspaceScopeEpoch, getWorkspaceScopeEpoch, getCacheEpochSnapshot, _resetCacheEpochsForTest
} from '../src/lib/cache-registry.mjs';
import {
  POST_CRAWL_FANOUT_PATH, notifyPostCrawlFanoutHttp, executePostCrawlFanout,
  schedulePostCrawlFanout, _resetFanoutBurstWindowForTest
} from '../src/modules/fanout/post-crawl-fanout.mjs';

describe('57. V6 Phase 1 Wave 1.0 Shared Contracts', () => {
  it('1. enforces 100-tag MAX_VISUAL_ANNOTATION_TAGS default and invalid maxItems fallback', () => {
    assert.equal(MAX_VISUAL_ANNOTATION_TAGS, 100);
    const rawTags = Array.from({ length: 125 }, (_, i) => `Decor Tag ${i + 1}`);
    const sanitized = sanitizeVisualAnnotations(rawTags);
    assert.equal(sanitized.length, 100);
    assert.equal(sanitized[0], 'Decor Tag 1');
    assert.equal(sanitized[99], 'Decor Tag 100');
    assert.equal(sanitizeVisualAnnotations(rawTags, { maxItems: 0 }).length, 100);
    assert.equal(sanitizeVisualAnnotations(rawTags, { maxItems: Number.NaN }).length, 100);
    assert.equal(sanitizeVisualAnnotations(rawTags, { maxItems: 12 }).length, 12);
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
    assert.equal(snap.workspace_id, 1);
    assert.equal(snap.scopes.keywords, 2);
    assert.equal(snap.scopes.pins, 2);
    assert.ok(snap.all >= 3);
    _resetCacheEpochsForTest();
  });

  it('4. executes post-crawl fan-out HTTP notification, sync flush, and safeWaitUntil scheduling', async () => {
    _resetCacheEpochsForTest();
    _resetFanoutBurstWindowForTest();
    assert.equal(POST_CRAWL_FANOUT_PATH, '/api/cache/post-crawl-fanout');

    const skippedRes = await notifyPostCrawlFanoutHttp({ appPublicUrl: '', apiSecretKey: 'secret' });
    assert.deepEqual(skippedRes, { ok: false, status: 0, body: null, skipped: true });

    let captured = null;
    const httpRes = await notifyPostCrawlFanoutHttp({
      appPublicUrl: 'http://127.0.0.1:3000/',
      apiSecretKey: 'test-secret-key',
      workspaceId: 7, folderId: 12, keywordId: 33,
      source: 'keyword_fleet', scopes: ['keywords', 'folders'],
      fetchImpl: async (url, init) => {
        captured = { url, init };
        return { ok: true, status: 200, json: async () => ({ success: true, flushed: true }) };
      }
    });
    assert.deepEqual([httpRes.ok, httpRes.status, httpRes.skipped], [true, 200, false]);
    assert.equal(captured.url, 'http://127.0.0.1:3000/api/cache/post-crawl-fanout');
    assert.equal(captured.init.headers['x-api-key'], 'test-secret-key');
    assert.deepEqual(JSON.parse(captured.init.body), {
      workspace_id: 7, folder_id: 12, keyword_id: 33, source: 'keyword_fleet', scopes: ['keywords', 'folders']
    });

    crossoverCache.set('ws:7:folder:12', { cached: 1 });
    const execRes = await executePostCrawlFanout({ workspaceId: 7, folderId: 12, source: 'unit', scopes: ['folders'] });
    assert.deepEqual([execRes.success, execRes.flushed, execRes.workspace_id, execRes.folder_id], [true, true, 7, 12]);
    assert.deepEqual(execRes.dispatched, {});
    assert.equal(crossoverCache.get('ws:7:folder:12'), undefined);
    assert.ok(execRes.epochs.scopes.folders >= 1);

    crossoverCache.set('ws:8:folder:44', { cached: 2 });
    const pending = [];
    const sched = schedulePostCrawlFanout({
      ctx: { waitUntil: (p) => pending.push(p) },
      workspaceId: 8, folderId: 44, source: 'unit_sched'
    });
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
    const folderSql = async (strings, ...values) => {
      const q = strings.join('?');
      if (q.includes('keyword_folders') && values[0] === 10) return [{ workspace_id: 1 }];
      return [];
    };

    const sched = schedulePostCrawlFanout({
      sql: folderSql,
      ctx: { waitUntil: (p) => pending.push(p) },
      workspaceId: null, folderId: 10, scopes: ['folders']
    });
    assert.deepEqual([sched.scheduled, sched.flushed, sched.epochs, pending.length], [true, false, null, 1]);
    assert.deepEqual(crossoverCache.get('ws:1:folder:10'), { ws: 1 });
    assert.deepEqual(crossoverCache.get('ws:2:folder:20'), { ws: 2 });
    assert.deepEqual([getWorkspaceScopeEpoch(1, 'folders'), getWorkspaceScopeEpoch(2, 'folders')], [0, 0]);

    await Promise.all(pending);
    assert.equal(crossoverCache.get('ws:1:folder:10'), undefined);
    assert.deepEqual(crossoverCache.get('ws:2:folder:20'), { ws: 2 });
    assert.ok(getWorkspaceScopeEpoch(1, 'folders') >= 1);
    assert.equal(getWorkspaceScopeEpoch(2, 'folders'), 0);

    keywordTaxonomyCache.set('ws:1:kw:55:tax', { ws: 1 });
    keywordTaxonomyCache.set('ws:2:kw:55:tax', { ws: 2 });
    const kwPending = [];
    const kwSql = async (strings, ...values) => {
      const q = strings.join('?');
      if (q.includes('workspace_keywords') && values[0] === 55) return [{ workspace_id: 1 }];
      return [];
    };
    const kwSched = schedulePostCrawlFanout({
      sql: kwSql,
      ctx: { waitUntil: (p) => kwPending.push(p) },
      workspaceId: null, keywordId: 55, scopes: ['keywords']
    });
    assert.deepEqual([kwSched.scheduled, kwSched.flushed, kwSched.epochs, kwPending.length], [true, false, null, 1]);
    assert.deepEqual(keywordTaxonomyCache.get('ws:1:kw:55:tax'), { ws: 1 });
    assert.deepEqual(keywordTaxonomyCache.get('ws:2:kw:55:tax'), { ws: 2 });
    await Promise.all(kwPending);
    assert.equal(keywordTaxonomyCache.get('ws:1:kw:55:tax'), undefined);
    assert.deepEqual(keywordTaxonomyCache.get('ws:2:kw:55:tax'), { ws: 2 });
    assert.ok(getWorkspaceScopeEpoch(1, 'keywords') >= 1);
    assert.equal(getWorkspaceScopeEpoch(2, 'keywords'), 0);

    crossoverCache.set('ws:1:folder:10', { ws: 1 });
    const globalPending = [];
    const globalSched = schedulePostCrawlFanout({
      ctx: { waitUntil: (p) => globalPending.push(p) },
      workspaceId: null, folderId: null, keywordId: null, scopes: ['folders']
    });
    assert.deepEqual([globalSched.scheduled, globalSched.flushed], [true, true]);
    assert.equal(crossoverCache.get('ws:1:folder:10'), undefined);
    assert.equal(crossoverCache.get('ws:2:folder:20'), undefined);
    await Promise.all(globalPending);
    keywordTaxonomyCache.delete('ws:2:kw:55:tax');
    _resetFanoutBurstWindowForTest();
    _resetCacheEpochsForTest();
  });

  it('6. [1B] flushes all owners of shared keyword_id and avoids global wipe on unmatched entities', async () => {
    _resetCacheEpochsForTest();
    _resetFanoutBurstWindowForTest();
    keywordTaxonomyCache.set('ws:1:kw:77:tax', { ws: 1 });
    keywordTaxonomyCache.set('ws:2:kw:77:tax', { ws: 2 });
    keywordTaxonomyCache.set('ws:3:kw:77:tax', { ws: 3 });
    crossoverCache.set('ws:3:folder:99', { ws: 3 });

    const seenQueries = [];
    const sharedKwSql = async (strings, ...values) => {
      const q = strings.join('?');
      seenQueries.push({ q, values });
      if (q.includes('workspace_keywords') && values[0] === 77) return [{ workspace_id: 2 }, { workspace_id: 1 }];
      if (q.includes('workspace_keywords') && values[0] === 88) return [{ workspace_id: 4 }];
      return [];
    };

    const multiRes = await executePostCrawlFanout({
      sql: sharedKwSql, workspaceId: null, keywordId: 77, scopes: ['keywords']
    });
    assert.equal(multiRes.flushed, true);
    assert.equal(multiRes.workspace_id, null);
    assert.deepEqual(multiRes.workspace_ids, [1, 2]);
    assert.ok(seenQueries[0].q.includes('SELECT DISTINCT workspace_id FROM workspace_keywords'));
    assert.ok(seenQueries[0].q.includes('ORDER BY workspace_id ASC'));
    assert.equal(keywordTaxonomyCache.get('ws:1:kw:77:tax'), undefined);
    assert.equal(keywordTaxonomyCache.get('ws:2:kw:77:tax'), undefined);
    assert.deepEqual(keywordTaxonomyCache.get('ws:3:kw:77:tax'), { ws: 3 });
    assert.deepEqual(crossoverCache.get('ws:3:folder:99'), { ws: 3 });
    assert.ok(multiRes.epochs[1].scopes.keywords >= 1);
    assert.ok(multiRes.epochs[2].scopes.keywords >= 1);
    assert.equal(getWorkspaceScopeEpoch(3, 'keywords'), 0);

    const singleRes = await executePostCrawlFanout({
      sql: sharedKwSql, workspaceId: null, keywordId: 88, scopes: ['keywords']
    });
    assert.equal(singleRes.flushed, true);
    assert.equal(singleRes.workspace_id, 4);
    assert.deepEqual(singleRes.workspace_ids, [4]);
    assert.equal(singleRes.epochs.workspace_id, 4);

    const beforeWs3All = getWorkspaceScopeEpoch(3, 'all');
    const beforeGlobalAll = getWorkspaceScopeEpoch(null, 'all');
    const missFolder = await executePostCrawlFanout({ sql: sharedKwSql, workspaceId: null, folderId: 9999 });
    const missKw = await executePostCrawlFanout({ sql: sharedKwSql, workspaceId: null, keywordId: 9999 });
    const noSql = await executePostCrawlFanout({ sql: null, workspaceId: null, folderId: 9999 });
    for (const r of [missFolder, missKw, noSql]) {
      assert.deepEqual([r.success, r.flushed, r.workspace_id, r.epochs], [true, false, null, null]);
      assert.deepEqual(r.workspace_ids, []);
    }
    assert.deepEqual(keywordTaxonomyCache.get('ws:3:kw:77:tax'), { ws: 3 });
    assert.deepEqual(crossoverCache.get('ws:3:folder:99'), { ws: 3 });
    assert.equal(getWorkspaceScopeEpoch(3, 'all'), beforeWs3All);
    assert.equal(getWorkspaceScopeEpoch(null, 'all'), beforeGlobalAll);
    keywordTaxonomyCache.delete('ws:3:kw:77:tax');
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

    await assert.rejects(
      () => executePostCrawlFanout({ sql: failingSql, workspaceId: null, keywordId: 42 }),
      (err) => err === pgErr && err.code === '42P01'
    );
    await assert.rejects(
      () => executePostCrawlFanout({ sql: failingSql, workspaceId: null, folderId: 11 }),
      (err) => err === pgErr
    );
    assert.deepEqual(crossoverCache.get('ws:1:folder:11'), { ws: 1 });
    assert.deepEqual(crossoverCache.get('ws:2:folder:22'), { ws: 2 });
    assert.deepEqual([
      getWorkspaceScopeEpoch(1, 'all'),
      getWorkspaceScopeEpoch(2, 'all'),
      getWorkspaceScopeEpoch(null, 'all')
    ], [0, 0, 0]);
    crossoverCache.delete('ws:1:folder:11');
    crossoverCache.delete('ws:2:folder:22');
    _resetFanoutBurstWindowForTest();
    _resetCacheEpochsForTest();
  });

  it('8. [2A] preserves strictly monotonic epochs across workspace and scope capacity evictions', () => {
    _resetCacheEpochsForTest();
    for (let i = 0; i < 5; i += 1) bumpWorkspaceScopeEpoch(1, ['keywords']);
    const beforeWs1Kw = getWorkspaceScopeEpoch(1, 'keywords');
    const beforeWs1All = getWorkspaceScopeEpoch(1, 'all');
    assert.deepEqual([beforeWs1Kw, beforeWs1All], [5, 5]);
    for (let wid = 2; wid <= 505; wid += 1) bumpWorkspaceScopeEpoch(wid, ['keywords']);
    assert.ok(getWorkspaceScopeEpoch(1, 'keywords') >= beforeWs1Kw);
    assert.ok(getWorkspaceScopeEpoch(1, 'all') >= beforeWs1All);
    bumpWorkspaceScopeEpoch(1, ['keywords']);
    assert.ok(getWorkspaceScopeEpoch(1, 'keywords') > beforeWs1Kw);
    assert.ok(getWorkspaceScopeEpoch(1, 'all') > beforeWs1All);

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
    assert.ok(getWorkspaceScopeEpoch(null, 'gscope_0') >= 3);
    assert.ok(getWorkspaceScopeEpoch(1, 'gscope_0') >= 3);
    bumpWorkspaceScopeEpoch(null, ['gscope_0']);
    assert.ok(getWorkspaceScopeEpoch(null, 'gscope_0') >= 4);

    _resetCacheEpochsForTest();
    assert.deepEqual([
      getWorkspaceScopeEpoch(1, 'keywords'),
      getWorkspaceScopeEpoch(1, 'all'),
      getWorkspaceScopeEpoch(null, 'gscope_0')
    ], [0, 0, 0]);
  });

  it('9. [2B] folds matched cache entry.scope into epoch bump without widening cache eviction', () => {
    _resetCacheEpochsForTest();
    crossoverCache.set('ws:1:folder:10', { cached: 1 });
    crossoverCache.set('ws:2:folder:10', { cached: 2 });
    campaignTaxonomyCache.set('ws:1:folder:10:tax', { tax: 1 });

    const res = invalidateWorkspaceCaches(1, { scopes: ['crossoverCache'] });
    assert.deepEqual(res.evicted_caches, ['crossoverCache']);
    assert.equal(crossoverCache.get('ws:1:folder:10'), undefined);
    assert.deepEqual(campaignTaxonomyCache.get('ws:1:folder:10:tax'), { tax: 1 });
    assert.deepEqual(crossoverCache.get('ws:2:folder:10'), { cached: 2 });
    assert.equal(getWorkspaceScopeEpoch(1, 'folders'), 1);
    assert.equal(getWorkspaceScopeEpoch(1, 'crossoverCache'), 1);
    assert.equal(getWorkspaceScopeEpoch(2, 'folders'), 0);

    invalidateWorkspaceCaches(1, { scopes: ['crossoverCache', 'campaignTaxonomyCache'] });
    assert.equal(getWorkspaceScopeEpoch(1, 'folders'), 2);
    assert.equal(campaignTaxonomyCache.get('ws:1:folder:10:tax'), undefined);
    crossoverCache.delete('ws:2:folder:10');
    _resetCacheEpochsForTest();
  });
});
