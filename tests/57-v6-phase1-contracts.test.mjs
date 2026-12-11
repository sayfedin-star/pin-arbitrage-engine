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
  crossoverCache, pulseMemoryCache, invalidateWorkspaceCaches, invalidateFolderCache, invalidateGlobalPulseCache,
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
});
