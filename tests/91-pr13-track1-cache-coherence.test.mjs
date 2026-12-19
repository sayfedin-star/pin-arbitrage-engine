/**
 * tests/91-pr13-track1-cache-coherence.test.mjs
 *
 * Comprehensive behavioral verification for PR #13 Track 1:
 *   1. Atomic multi-scope `scopes` array, backward-compatible `scope` string, `'all'` sentinel,
 *      validation (400), and browser-session cross-workspace confinement (403 / workspace lock)
 *   2. Gated workspace-settings bootstrap & newborn discovery memory resets
 *   3. Global specific-scope HTTP edge cache eviction (unprefixed + ws:<id>:*) & live HTTP 200 -> 304 -> 200 bust
 *   4. Expanded scope epoch synchronization (2a) & search autocomplete eviction across all 5 entity scopes (2b)
 *   5. Workspace campaign-count coherence (2c), live trends/taxonomy coherence (2d),
 *      zero-stampede URL global saves write-back (2e), and atomic harvester/workflow callbacks (3)
 *
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { CSRF_HEADER_NAME } from '../src/http/auth-gate.mjs';
import { _resetLoginRateLimiterForTest } from '../src/http/client-ip.mjs';
import {
  getCachedOrFetch,
  invalidateEdgeCache
} from '../src/http/security-and-response.mjs';
import {
  getWorkspaceScopeEpoch,
  _resetCacheEpochsForTest
} from '../src/lib/cache-epochs.mjs';
import {
  invalidateWorkspaceCaches,
  scopedTaxonomyCache,
  crossoverCache,
  pinDossierCache,
  domainIntelligenceCache,
  creatorIntelligenceCache,
  searchAutocompleteCache,
  pulseMemoryCache,
  workspacesListCache,
  workspaceSettingsBootstrapCache
} from '../src/lib/cache-registry.mjs';
import { TtlSingleflightCache } from '../src/lib/ttl-cache.mjs';
import {
  inMemoryRunProgressCache,
  activeRunAbortControllers,
  setInMemoryRunProgress
} from '../src/modules/newborn/run-queue-state.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  loginTestSession
} from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';
import {
  runFolderWorkspaceCoherenceTests,
  runTrendsAndTaxonomyCoherenceTests,
  runZeroStampedeGlobalSavesTests,
  runHarvesterAndWorkflowCallbackTests
} from './helpers/pr13-track1-tests.mjs';

const WORKSPACES_ROWS = [
  { id: 1, name: 'Workspace 1', slug: 'ws-1', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];

const API_HEADERS = (wid = null) => ({
  'x-api-key': TEST_API_KEY,
  'content-type': 'application/json',
  ...(wid !== null ? { 'x-workspace-id': String(wid) } : {})
});

describe('PR #13 Track 1 — Atomic Multi-Scope Cache Invalidation, Epoch Coherence & Stampede Guard', () => {
  it('1. validates scopes/workspace_id, confines browser sessions (403 on foreign/all & workspace-locked wildcards), and executes atomic multi-scope flushes', async () => {
    _resetCacheEpochsForTest();
    _resetLoginRateLimiterForTest();
    invalidateWorkspaceCaches(null);
    inMemoryRunProgressCache.clear();
    activeRunAbortControllers.clear();

    const sql = createMockSql((q) => (/FROM workspaces/i.test(q) ? WORKSPACES_ROWS : []));
    const app = await createPooledTestApp({ sql });
    try {
      // 400 validation on invalid scopes array or invalid workspace_id
      for (const badPayload of [
        { scopes: 'domains' },
        { scopes: [123] },
        { scopes: [''] },
        { workspace_id: 'invalid_ws', scopes: ['domains'] },
        { workspace_id: 0, scopes: ['domains'] }
      ]) {
        const badRes = await app.inject({
          method: 'POST', url: '/api/cache/invalidate', headers: API_HEADERS(1), payload: badPayload
        });
        assert.equal(badRes.statusCode, 400, `Expected 400 for ${JSON.stringify(badPayload)}`);
      }

      // Browser-session variants: pae_session, pae_shield_auth cookie, x-pae-edge-auth: cookie
      const session = await loginTestSession(app);
      const browserVariants = [
        {
          label: 'pae_session',
          headers: {
            cookie: `${session.cookie}; pae_workspace_id=1`,
            [CSRF_HEADER_NAME]: session.csrfToken,
            'content-type': 'application/json'
          }
        },
        {
          label: 'x-pae-edge-auth:cookie',
          headers: {
            'x-api-key': TEST_API_KEY,
            'x-pae-edge-auth': 'cookie',
            'x-workspace-id': '1',
            'content-type': 'application/json'
          }
        },
        {
          label: 'pae_shield_auth_cookie',
          headers: {
            'x-api-key': TEST_API_KEY,
            cookie: 'pae_shield_auth=v1.fake.sig; pae_workspace_id=1',
            'content-type': 'application/json'
          }
        }
      ];

      for (const variant of browserVariants) {
        domainIntelligenceCache.set('ws:1:domain:a.com', { v: 1 });
        domainIntelligenceCache.set('ws:2:domain:b.com', { v: 2 });
        workspaceSettingsBootstrapCache.set('ws:2:settings', { v: 2 });
        setInMemoryRunProgress(901, { workspace_id: 1, status: 'completed' });
        setInMemoryRunProgress(902, { workspace_id: 2, status: 'completed' });

        // Reject foreign workspace_id AND 'all' sentinel with 403
        for (const forbiddenBody of [
          { workspace_id: 2, scopes: ['domains'] },
          { workspace_id: 'all', scopes: ['domains'] }
        ]) {
          const res403 = await app.inject({
            method: 'POST', url: '/api/cache/invalidate', headers: variant.headers, payload: forbiddenBody
          });
          assert.equal(res403.statusCode, 403, `${variant.label} must reject ${JSON.stringify(forbiddenBody)} with 403`);
          assert.equal(res403.json().error, 'CROSS_WORKSPACE_CACHE_FLUSH_FORBIDDEN');
          assert.deepEqual(domainIntelligenceCache.get('ws:2:domain:b.com'), { v: 2 });
        }

        // Wildcard / empty browser flush confined strictly to active workspace (WS1)
        for (const wildcardBody of [{ scope: 'global' }, { scopes: ['all'] }, {}]) {
          domainIntelligenceCache.set('ws:1:domain:a.com', { v: 1 });
          domainIntelligenceCache.set('ws:2:domain:b.com', { v: 2 });
          setInMemoryRunProgress(901, { workspace_id: 1, status: 'completed' });
          setInMemoryRunProgress(902, { workspace_id: 2, status: 'completed' });

          const resWs = await app.inject({
            method: 'POST', url: '/api/cache/invalidate', headers: variant.headers, payload: wildcardBody
          });
          assert.equal(resWs.statusCode, 200);
          assert.equal(resWs.json().invalidated_all_workspaces, false, `${variant.label} must force invalidated_all_workspaces=false`);
          assert.equal(resWs.json().workspace_id, 1);
          assert.equal(resWs.json().scope, 'workspace');
          assert.equal(domainIntelligenceCache.get('ws:1:domain:a.com'), undefined);
          assert.deepEqual(domainIntelligenceCache.get('ws:2:domain:b.com'), { v: 2 });
          assert.deepEqual(workspaceSettingsBootstrapCache.get('ws:2:settings'), { v: 2 });
          assert.equal(inMemoryRunProgressCache.has(901), false);
          assert.equal(inMemoryRunProgressCache.has(902), true, 'Browser flush must not wipe WS2 newborn progress');
        }
      }

      // Machine caller with workspace_id: 'all' overrides x-workspace-id header and flushes multi-scope atomically
      domainIntelligenceCache.set('ws:1:domain:a.com', { v: 1 });
      domainIntelligenceCache.set('ws:2:domain:b.com', { v: 2 });
      creatorIntelligenceCache.set('ws:1:creator:alice', { v: 1 });
      creatorIntelligenceCache.set('ws:2:creator:bob', { v: 2 });
      const allRes = await app.inject({
        method: 'POST', url: '/api/cache/invalidate', headers: API_HEADERS(1),
        payload: { scopes: ['domains', 'creators'], workspace_id: 'all', event: 'atomic_all' }
      });
      assert.equal(allRes.statusCode, 200);
      assert.equal(allRes.json().invalidated_all_workspaces, true);
      assert.equal(allRes.json().workspace_id, 'all');
      assert.deepEqual(allRes.json().scopes, ['domains', 'creators']);
      assert.equal(domainIntelligenceCache.get('ws:1:domain:a.com'), undefined);
      assert.equal(domainIntelligenceCache.get('ws:2:domain:b.com'), undefined);
      assert.equal(creatorIntelligenceCache.get('ws:1:creator:alice'), undefined);
      assert.equal(creatorIntelligenceCache.get('ws:2:creator:bob'), undefined);
    } finally {
      inMemoryRunProgressCache.clear();
      activeRunAbortControllers.clear();
      invalidateWorkspaceCaches(null);
      await invalidateEdgeCache();
      _resetLoginRateLimiterForTest();
      await app.close();
    }
  });

  it('2. gates workspace-settings bootstrap resets and newborn discovery memory resets strictly to intersecting scopes', async () => {
    _resetCacheEpochsForTest();
    invalidateWorkspaceCaches(null);
    inMemoryRunProgressCache.clear();
    activeRunAbortControllers.clear();

    const sql = createMockSql((q) => (/FROM workspaces/i.test(q) ? WORKSPACES_ROWS : []));
    const app = await createPooledTestApp({ sql });
    try {
      const seedAll = () => {
        workspaceSettingsBootstrapCache.set('ws:1:settings', { ws: 1 });
        workspaceSettingsBootstrapCache.set('ws:2:settings', { ws: 2 });
        workspacesListCache.set('all_workspaces', WORKSPACES_ROWS);
        creatorIntelligenceCache.set('ws:1:creator:c1', { ws: 1 });
        domainIntelligenceCache.set('ws:2:domain:d2.com', { ws: 2 });
        setInMemoryRunProgress(501, { workspace_id: 1, status: 'completed' });
        setInMemoryRunProgress(502, { workspace_id: 1, status: 'running' });
        setInMemoryRunProgress(503, { workspace_id: 2, status: 'completed' });
        activeRunAbortControllers.set(502, new AbortController());
      };

      // Targeted creators/watchlist and domains/pins/folders/pulse flushes must NOT wipe settings or newborn memory
      seedAll();
      const cRes = await app.inject({
        method: 'POST', url: '/api/cache/invalidate', headers: API_HEADERS(),
        payload: { scopes: ['creators', 'watchlist'], workspace_id: 'all', event: 'creator_profile_metrics' }
      });
      assert.equal(cRes.statusCode, 200);
      assert.equal(creatorIntelligenceCache.get('ws:1:creator:c1'), undefined);
      assert.deepEqual(workspaceSettingsBootstrapCache.get('ws:1:settings'), { ws: 1 });
      assert.deepEqual(workspaceSettingsBootstrapCache.get('ws:2:settings'), { ws: 2 });
      assert.ok(workspacesListCache.get('all_workspaces'));
      assert.equal(inMemoryRunProgressCache.has(501), true);
      assert.equal(inMemoryRunProgressCache.has(503), true);

      const dRes = await app.inject({
        method: 'POST', url: '/api/cache/invalidate', headers: API_HEADERS(),
        payload: { scopes: ['domains', 'pins', 'folders', 'pulse'], event: 'domain_intelligence' }
      });
      assert.equal(dRes.statusCode, 200);
      assert.equal(domainIntelligenceCache.get('ws:2:domain:d2.com'), undefined);
      assert.deepEqual(workspaceSettingsBootstrapCache.get('ws:1:settings'), { ws: 1 });
      assert.deepEqual(workspaceSettingsBootstrapCache.get('ws:2:settings'), { ws: 2 });
      assert.equal(inMemoryRunProgressCache.has(501), true);
      assert.equal(inMemoryRunProgressCache.has(503), true);

      // Intersecting settings scope -> evicts ONLY targeted WS settings, spares WS2 & newborn progress
      const sRes = await app.inject({
        method: 'POST', url: '/api/cache/invalidate', headers: API_HEADERS(),
        payload: { scopes: ['settings'], workspace_id: 1 }
      });
      assert.equal(sRes.statusCode, 200);
      assert.equal(workspaceSettingsBootstrapCache.get('ws:1:settings'), undefined);
      assert.deepEqual(workspaceSettingsBootstrapCache.get('ws:2:settings'), { ws: 2 });
      assert.equal(inMemoryRunProgressCache.has(501), true);

      // Intersecting newborn scope (WS1) -> evicts WS1 idle run, preserves active run & WS2 run & WS2 settings
      seedAll();
      const nbWs1 = await app.inject({
        method: 'POST', url: '/api/cache/invalidate', headers: API_HEADERS(),
        payload: { scopes: ['newborn'], workspace_id: 1 }
      });
      assert.equal(nbWs1.statusCode, 200);
      assert.equal(inMemoryRunProgressCache.has(501), false);
      assert.equal(inMemoryRunProgressCache.has(502), true, 'Active abort-controller run must survive');
      assert.equal(inMemoryRunProgressCache.has(503), true, 'WS2 newborn progress must survive WS1 flush');
      assert.deepEqual(workspaceSettingsBootstrapCache.get('ws:1:settings'), { ws: 1 });

      // Global newborn scope -> evicts both WS1 & WS2 idle runs, preserves active run & settings
      const nbAll = await app.inject({
        method: 'POST', url: '/api/cache/invalidate', headers: API_HEADERS(),
        payload: { scopes: ['newborn'], workspace_id: 'all' }
      });
      assert.equal(nbAll.statusCode, 200);
      assert.equal(inMemoryRunProgressCache.has(503), false);
      assert.equal(inMemoryRunProgressCache.has(502), true);
      assert.deepEqual(workspaceSettingsBootstrapCache.get('ws:2:settings'), { ws: 2 });
    } finally {
      inMemoryRunProgressCache.clear();
      activeRunAbortControllers.clear();
      invalidateWorkspaceCaches(null);
      await invalidateEdgeCache();
      await app.close();
    }
  });

  it('3. evicts unprefixed & ws:<id>:* HTTP edge cache entries on global specific-scope flushes and busts stale HTTP 200/304 ETags', async () => {
    _resetCacheEpochsForTest();
    invalidateWorkspaceCaches(null);
    await invalidateEdgeCache();

    let version = 1;
    let dbKwQueries = 0;
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces/i.test(q)) return WORKSPACES_ROWS;
      if (/FROM tracked_keywords/i.test(q)) {
        dbKwQueries += 1;
        const wid = vals.includes(2) ? 2 : 1;
        return [{
          id: wid * 100 + version,
          keyword: `decor ws${wid} v${version}`,
          canonical_keyword: `decor-ws${wid}-v${version}`,
          workspace_id: wid,
          status: 'active',
          total_pins: version * 10
        }];
      }
      return [];
    });
    const app = await createPooledTestApp({ sql });
    let unprefixedDomainsFetches = 0;
    let ws1DomainsFetches = 0;
    let ws2DomainsFetches = 0;
    let ws1CreatorsKeepFetches = 0;

    try {
      // Seed unprefixed + workspace-prefixed edgeCache entries
      await getCachedOrFetch('domains:global:probe', async () => ({ v: ++unprefixedDomainsFetches }), 60_000, 60_000);
      await getCachedOrFetch('ws:1:domains:top', async () => ({ v: ++ws1DomainsFetches }), 60_000, 60_000);
      await getCachedOrFetch('ws:2:domains:top', async () => ({ v: ++ws2DomainsFetches }), 60_000, 60_000);
      await getCachedOrFetch('ws:1:creators:keep', async () => ({ v: ++ws1CreatorsKeepFetches }), 60_000, 60_000);

      // Global specific-scope machine flush (workspace_id omitted)
      const gDomRes = await app.inject({
        method: 'POST', url: '/api/cache/invalidate', headers: API_HEADERS(),
        payload: { scopes: ['domains', 'pins', 'folders', 'pulse'], event: 'domain_intelligence' }
      });
      assert.equal(gDomRes.statusCode, 200);
      assert.equal(gDomRes.json().invalidated_all_workspaces, true);

      await getCachedOrFetch('domains:global:probe', async () => ({ v: ++unprefixedDomainsFetches }), 60_000, 60_000);
      await getCachedOrFetch('ws:1:domains:top', async () => ({ v: ++ws1DomainsFetches }), 60_000, 60_000);
      await getCachedOrFetch('ws:2:domains:top', async () => ({ v: ++ws2DomainsFetches }), 60_000, 60_000);
      await getCachedOrFetch('ws:1:creators:keep', async () => ({ v: ++ws1CreatorsKeepFetches }), 60_000, 60_000);
      assert.equal(unprefixedDomainsFetches, 2, 'Global specific-scope flush must evict unprefixed edge key');
      assert.equal(ws1DomainsFetches, 2, 'Global specific-scope flush must evict ws:1 edge key');
      assert.equal(ws2DomainsFetches, 2, 'Global specific-scope flush must evict ws:2 edge key');
      assert.equal(ws1CreatorsKeepFetches, 1, 'Unrelated creators edge scope must survive domain_intelligence flush');

      // End-to-end HTTP 200 -> HTTP 304 -> global invalidation -> fresh HTTP 200 (busting stale If-None-Match) across WS1 & WS2
      const ws1First = await app.inject({ method: 'GET', url: '/api/keywords', headers: API_HEADERS(1) });
      const ws2First = await app.inject({ method: 'GET', url: '/api/keywords', headers: API_HEADERS(2) });
      assert.equal(ws1First.statusCode, 200);
      assert.equal(ws2First.statusCode, 200);
      const etag1 = ws1First.headers.etag;
      const etag2 = ws2First.headers.etag;
      assert.ok(etag1 && etag2, 'GET /api/keywords must emit Weak ETags');

      const queriesBefore304 = dbKwQueries;
      const ws1NotMod = await app.inject({
        method: 'GET', url: '/api/keywords', headers: { ...API_HEADERS(1), 'if-none-match': etag1 }
      });
      const ws2NotMod = await app.inject({
        method: 'GET', url: '/api/keywords', headers: { ...API_HEADERS(2), 'if-none-match': etag2 }
      });
      assert.equal(ws1NotMod.statusCode, 304);
      assert.equal(ws2NotMod.statusCode, 304);
      assert.equal(dbKwQueries, queriesBefore304, 'Warm edgeCache + ETag 304 must execute 0 DB queries');

      // Simulate global enrichment update + single atomic global invalidation
      version = 2;
      const invAll = await app.inject({
        method: 'POST', url: '/api/cache/invalidate', headers: API_HEADERS(),
        payload: { scopes: ['keywords'], workspace_id: 'all', event: 'global_enrichment' }
      });
      assert.equal(invAll.statusCode, 200);

      const ws1Fresh = await app.inject({
        method: 'GET', url: '/api/keywords', headers: { ...API_HEADERS(1), 'if-none-match': etag1 }
      });
      const ws2Fresh = await app.inject({
        method: 'GET', url: '/api/keywords', headers: { ...API_HEADERS(2), 'if-none-match': etag2 }
      });
      assert.equal(ws1Fresh.statusCode, 200, 'WS1 must receive fresh 200 after global flush, not stale 304');
      assert.equal(ws2Fresh.statusCode, 200, 'WS2 must receive fresh 200 after global flush, not stale 304');
      assert.notEqual(ws1Fresh.headers.etag, etag1);
      assert.notEqual(ws2Fresh.headers.etag, etag2);
      assert.equal(ws1Fresh.json().keywords[0].keyword, 'decor ws1 v2');
      assert.equal(ws2Fresh.json().keywords[0].keyword, 'decor ws2 v2');
    } finally {
      invalidateWorkspaceCaches(null);
      await invalidateEdgeCache();
      await app.close();
    }
  });

  it('4. [Req 2a & 2b] synchronizes expanded scope epochs and evicts search autocomplete (process-local & edge) across creators, domains, keywords, folders & pins', async () => {
    _resetCacheEpochsForTest();
    invalidateWorkspaceCaches(null);
    await invalidateEdgeCache();

    const expectations = [
      { scope: 'creators', expectedDeps: ['creators', 'watchlist', 'pins', 'folders', 'search', 'taxonomy', 'keywords', 'trends'] },
      { scope: 'domains', expectedDeps: ['domains', 'folders', 'pulse', 'pins', 'search', 'taxonomy', 'keywords', 'trends'] },
      { scope: 'keywords', expectedDeps: ['keywords', 'folders', 'search', 'taxonomy', 'pins', 'trends'] },
      { scope: 'folders', expectedDeps: ['folders', 'search', 'taxonomy', 'keywords', 'pins', 'trends'] },
      { scope: 'pins', expectedDeps: ['pins', 'folders', 'search', 'taxonomy', 'keywords', 'trends'] }
    ];

    let ws1SearchEdgeFetches = 0;
    let ws2SearchEdgeFetches = 0;
    try {
      for (const { scope, expectedDeps } of expectations) {
        _resetCacheEpochsForTest();
        searchAutocompleteCache.set('ws:1:search:oak', { ws: 1 });
        searchAutocompleteCache.set('ws:2:search:oak', { ws: 2 });
        crossoverCache.set('ws:1:folder:9', { ws: 1 });
        pulseMemoryCache.set('ws:1:pulse:all:24h', { ws: 1 });
        scopedTaxonomyCache.set('ws:1:folder:9:tax', { ws: 1 });
        pinDossierCache.set('ws:1:pin:777', { ws: 1 });
        scopedTaxonomyCache.set('ws:1:kw:9:tax', { ws: 1 });

        await getCachedOrFetch('ws:1:search:autocomplete?q=oak', async () => ({ v: ++ws1SearchEdgeFetches }), 60_000, 60_000);
        await getCachedOrFetch('ws:2:search:autocomplete?q=oak', async () => ({ v: ++ws2SearchEdgeFetches }), 60_000, 60_000);
        const preWs1Edge = ws1SearchEdgeFetches;
        const preWs2Edge = ws2SearchEdgeFetches;

        // Multi-scope epoch vector cache reading dependent slices
        const vectorCache = new TtlSingleflightCache({ maxEntries: 10, scopes: expectedDeps });
        vectorCache.set('ws:1:composite', { fresh: true });
        vectorCache.set('ws:2:composite', { fresh: true });

        const inv = invalidateWorkspaceCaches(1, { scopes: [scope] });
        assert.equal(searchAutocompleteCache.get('ws:1:search:oak'), undefined, `${scope} must evict WS1 searchAutocompleteCache`);
        assert.deepEqual(searchAutocompleteCache.get('ws:2:search:oak'), { ws: 2 }, `${scope} must preserve WS2 searchAutocompleteCache`);
        assert.equal(vectorCache.get('ws:1:composite'), undefined, `${scope} must stale WS1 multi-scope vector`);
        assert.deepEqual(vectorCache.get('ws:2:composite'), { fresh: true }, `${scope} must preserve WS2 multi-scope vector`);

        for (const dep of expectedDeps) {
          assert.ok(inv.expanded_scopes.includes(dep), `${scope} expanded_scopes must include ${dep}`);
          assert.ok(getWorkspaceScopeEpoch(1, dep) > 0, `${scope} must bump WS1 epoch for dependent scope ${dep}`);
          assert.equal(getWorkspaceScopeEpoch(2, dep), 0, `${scope} must not bump WS2 epoch for ${dep}`);
        }

        await getCachedOrFetch('ws:1:search:autocomplete?q=oak', async () => ({ v: ++ws1SearchEdgeFetches }), 60_000, 60_000);
        await getCachedOrFetch('ws:2:search:autocomplete?q=oak', async () => ({ v: ++ws2SearchEdgeFetches }), 60_000, 60_000);
        assert.equal(ws1SearchEdgeFetches, preWs1Edge + 1, `${scope} must evict WS1 search HTTP edge cache`);
        assert.equal(ws2SearchEdgeFetches, preWs2Edge, `${scope} must preserve WS2 search HTTP edge cache`);
      }

      // Folder-scoped invalidation preserves taxonomy isolation (folderScoped=true)
      _resetCacheEpochsForTest();
      scopedTaxonomyCache.set('ws:1:folder:9:tax', { f: 9 });
      scopedTaxonomyCache.set('ws:1:folder:10:tax', { f: 10 });
      scopedTaxonomyCache.set('ws:1:kw:9:tax', { k: 9 });
      const preTaxEp = getWorkspaceScopeEpoch(1, 'taxonomy');
      const folderInv = invalidateWorkspaceCaches(1, { folderId: 9, scopes: ['folders'] });
      assert.equal(folderInv.expanded_scopes.includes('taxonomy'), false, 'folderScoped invalidation must isolate taxonomy');
      assert.equal(getWorkspaceScopeEpoch(1, 'taxonomy'), preTaxEp);
      assert.equal(scopedTaxonomyCache.get('ws:1:folder:9:tax'), undefined);
      assert.deepEqual(scopedTaxonomyCache.get('ws:1:folder:10:tax'), { f: 10 });
      assert.deepEqual(scopedTaxonomyCache.get('ws:1:kw:9:tax'), { k: 9 });
    } finally {
      invalidateWorkspaceCaches(null);
      await invalidateEdgeCache();
      _resetCacheEpochsForTest();
    }
  });

  it('5. [Req 2c] evicts global workspacesListCache and workspaces HTTP edge cache on folder create, rename, and delete', async () => {
    await runFolderWorkspaceCoherenceTests();
  });

  it('6. [Req 2d] passes workspaceId on live trends refresh and invalidates trends & taxonomy caches on trends refresh and folder/workspace taxonomy toggles', async () => {
    await runTrendsAndTaxonomyCoherenceTests();
  });

  it('7. [Req 2e] enforces zero-stampede batch destination-URL global saves write-back guard (0 churn on unchanged counts; targeted eviction on increase)', async () => {
    await runZeroStampedeGlobalSavesTests();
  });

  it('8. [Req 3] verifies atomic 5-scope taxonomy harvester webhook (targeted numeric & scheduled all) and workflow hygiene validation', async () => {
    await runHarvesterAndWorkflowCallbackTests();
  });
});
