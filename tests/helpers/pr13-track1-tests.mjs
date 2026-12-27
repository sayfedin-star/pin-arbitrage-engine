/**
 * tests/helpers/pr13-track1-tests.mjs
 *
 * Extracted behavioral test helpers for PR #13 Track 1:
 *   - Workspace campaign-count coherence on folder create / rename / delete (Req 2c)
 *   - Live trends refresh & folder/workspace taxonomy inclusion coherence (Req 2d)
 *   - Zero-stampede batch destination-URL global saves write-back guard (Req 2e)
 *   - Atomic taxonomy harvester & workflow invalidation callbacks (Req 3)
 *
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';

import { getCachedOrFetch, invalidateEdgeCache } from '../../src/http/security-and-response.mjs';
import {
  getWorkspaceScopeEpoch,
  _resetCacheEpochsForTest
} from '../../src/lib/cache-epochs.mjs';
import {
  invalidateWorkspaceCaches,
  trendsCache,
  scopedTaxonomyCache,
  pinDossierCache,
  foldersListCache,
  workspaceSettingsBootstrapCache
} from '../../src/lib/cache-registry.mjs';
import { getCachedWorkspaceSettingsBootstrap } from '../../src/routes/workspaces-settings-payload.mjs';
import { persistUrlGlobalSavesWriteBack } from '../../src/modules/pins/url-global-saves-service.mjs';
import { _resetBatchGlobalSavesRateLimitForTest } from '../../src/routes/urls-global-saves-policy.mjs';
import { notifyVpsCacheInvalidate } from '../../src/modules/keywords/taxonomy-harvester-sync.mjs';
import { verifyWorkflowVaultAndDualModeHygiene } from '../../scripts/lib/workflow-hygiene-check.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  withMockedGlobalFetch
} from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

const WS_HEADERS = (wid = 1) => ({
  'x-api-key': TEST_API_KEY,
  'x-workspace-id': String(wid),
  'content-type': 'application/json'
});

function createInitialFolderState(nextFolderId = 50) {
  return {
    nextFolderId,
    wsListQueries: 0,
    wsSettingsReads: {},
    wsTaxIncRel: { 1: true, 2: true },
    workspaces: [
      { id: 1, name: 'WS1', slug: 'ws-1', icon: 'briefcase', is_default: true, campaign_count: 1 },
      { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
    ],
    folders: new Map([
      [10, { id: 10, name: 'WS1 Camp', workspace_id: 1, metadata: { status: 'active' } }],
      [20, { id: 20, name: 'WS2 Camp', workspace_id: 2, metadata: { status: 'active' } }]
    ])
  };
}

function buildFolderWorkspaceMockSql(state) {
  const nowIso = () => new Date().toISOString();
  return createMockSql((q, vals) => {
    if (/FROM workspaces\s+WHERE id =/i.test(q)) return state.workspaces.filter((w) => w.id === Number(vals[0]));
    if (/FROM workspaces/i.test(q)) {
      state.wsListQueries += 1;
      return state.workspaces.map((w) => ({ ...w }));
    }
    if (/SELECT\s+.*FROM workspace_settings/i.test(q)) {
      const wid = Number(vals[0]) || 1;
      state.wsSettingsReads[wid] = (state.wsSettingsReads[wid] || 0) + 1;
      const incRel = state.wsTaxIncRel[wid] ?? true;
      return [{ workspace_id: wid, default_serp_top_n: 25, taxonomy_scope_include_related: incRel, extraction_targets: { taxonomy_scope_include_related: incRel }, pin_graph_rules: {}, updated_at: nowIso() }];
    }
    if (/UPDATE workspace_settings|INSERT INTO workspace_settings/i.test(q)) {
      const wid = Number(vals.find((v) => v === 1 || v === 2)) || 1;
      const incRel = state.wsTaxIncRel[wid] ?? false;
      return [{ workspace_id: wid, default_serp_top_n: 25, taxonomy_scope_include_related: incRel, extraction_targets: { taxonomy_scope_include_related: incRel }, pin_graph_rules: {}, updated_at: nowIso() }];
    }
    if (/INSERT INTO keyword_folders/i.test(q)) {
      const wid = Number(vals.find((v, idx) => idx >= 4 && (v === 1 || v === 2))) || 1;
      state.workspaces[0].campaign_count += 1;
      const created = { id: state.nextFolderId++, name: String(vals[0] || 'New Camp'), description: '', color: '#ec4899', icon: 'folder', project_id: 'default', workspace_id: wid, metadata: { status: 'active' }, created_at: nowIso(), updated_at: nowIso() };
      state.folders.set(created.id, created);
      return [created];
    }
    if (/UPDATE keyword_folders/i.test(q)) {
      const fid = Number(vals[vals.length - 2]);
      const existing = state.folders.get(fid) || { id: fid, name: 'Camp 10', workspace_id: 1, metadata: { status: 'active' } };
      const next = { ...existing, name: typeof vals[0] === 'string' && vals[0] ? vals[0] : existing.name, updated_at: nowIso() };
      state.folders.set(fid, next);
      return [next];
    }
    if (/DELETE FROM keyword_folders/i.test(q)) {
      const fid = Number(vals[0]);
      const removed = state.folders.get(fid) || { id: fid, name: 'Deleted Camp', workspace_id: 1 };
      state.folders.delete(fid);
      state.workspaces[0].campaign_count = Math.max(0, state.workspaces[0].campaign_count - 1);
      return [removed];
    }
    if (/FROM keyword_folders/i.test(q) && !/LOWER\(BTRIM\(name\)\)/i.test(q)) {
      const wid = vals.includes(2) ? 2 : 1;
      const fid = vals.find((v) => Number.isInteger(Number(v)) && Number(v) >= 10);
      if (fid && state.folders.has(Number(fid))) {
        const f = state.folders.get(Number(fid));
        return f.workspace_id === wid ? [f] : [];
      }
      return Array.from(state.folders.values()).filter((f) => f.workspace_id === wid);
    }
    return [];
  });
}

export async function runFolderWorkspaceCoherenceTests() {
  _resetCacheEpochsForTest();
  invalidateWorkspaceCaches(null);
  const state = createInitialFolderState(50);
  const sql = buildFolderWorkspaceMockSql(state);
  const app = await createPooledTestApp({ sql });
  let wsEdgeFetches = 0;
  try {
    const warmSharedAndWs2 = async () => {
      await app.inject({ method: 'GET', url: '/api/workspaces', headers: WS_HEADERS(1) });
      await getCachedOrFetch('workspaces:list:bootstrap', async () => ({ v: ++wsEdgeFetches }), 60_000, 60_000);
      foldersListCache.set('ws:2:list:default', [{ id: 20 }]);
      await getCachedWorkspaceSettingsBootstrap(sql, 2, { env: {} });
    };

    // 1. Create folder -> evicts workspacesListCache + workspaces HTTP edge cache; preserves WS2 caches
    await warmSharedAndWs2();
    const [preCreateWsSql, preCreateEdge, preCreateWs2Settings] = [state.wsListQueries, wsEdgeFetches, state.wsSettingsReads[2]];
    const createRes = await app.inject({ method: 'POST', url: '/api/folders', headers: WS_HEADERS(1), payload: { name: 'Autumn Decor' } });
    assert.equal(createRes.statusCode, 200);
    const createdId = createRes.json().folder.id;
    const afterCreateWs = await app.inject({ method: 'GET', url: '/api/workspaces', headers: WS_HEADERS(1) });
    assert.equal(afterCreateWs.statusCode, 200);
    assert.ok(state.wsListQueries > preCreateWsSql, 'POST /api/folders must evict workspacesListCache');
    assert.equal(afterCreateWs.json().workspaces[0].campaign_count, 2);
    await getCachedOrFetch('workspaces:list:bootstrap', async () => ({ v: ++wsEdgeFetches }), 60_000, 60_000);
    assert.equal(wsEdgeFetches, preCreateEdge + 1, 'POST /api/folders must evict workspaces HTTP edge cache slice');
    assert.deepEqual(foldersListCache.get('ws:2:list:default'), [{ id: 20 }], 'WS2 foldersListCache must survive');
    await getCachedWorkspaceSettingsBootstrap(sql, 2, { env: {} });
    assert.equal(state.wsSettingsReads[2], preCreateWs2Settings, 'WS2 workspaceSettingsBootstrapCache must survive');

    // 2. Rename folder -> evicts workspacesListCache + workspaces HTTP edge cache
    await warmSharedAndWs2();
    const [preRenameWsSql, preRenameEdge] = [state.wsListQueries, wsEdgeFetches];
    const renameRes = await app.inject({ method: 'PATCH', url: `/api/folders/${createdId}`, headers: WS_HEADERS(1), payload: { name: 'Autumn Decor Renamed' } });
    assert.equal(renameRes.statusCode, 200);
    await app.inject({ method: 'GET', url: '/api/workspaces', headers: WS_HEADERS(1) });
    assert.ok(state.wsListQueries > preRenameWsSql, 'PATCH /api/folders/:id rename must evict workspacesListCache');
    await getCachedOrFetch('workspaces:list:bootstrap', async () => ({ v: ++wsEdgeFetches }), 60_000, 60_000);
    assert.equal(wsEdgeFetches, preRenameEdge + 1, 'PATCH /api/folders/:id rename must evict workspaces HTTP edge cache');

    // 3. Delete folder -> evicts workspacesListCache + workspaces HTTP edge cache; preserves WS2
    await warmSharedAndWs2();
    const [preDelWsSql, preDelEdge, preDelWs2Settings] = [state.wsListQueries, wsEdgeFetches, state.wsSettingsReads[2]];
    const delRes = await app.inject({ method: 'DELETE', url: `/api/folders/${createdId}`, headers: WS_HEADERS(1) });
    assert.equal(delRes.statusCode, 200);
    const afterDelWs = await app.inject({ method: 'GET', url: '/api/workspaces', headers: WS_HEADERS(1) });
    assert.ok(state.wsListQueries > preDelWsSql, 'DELETE /api/folders/:id must evict workspacesListCache');
    assert.equal(afterDelWs.json().workspaces[0].campaign_count, 1);
    await getCachedOrFetch('workspaces:list:bootstrap', async () => ({ v: ++wsEdgeFetches }), 60_000, 60_000);
    assert.equal(wsEdgeFetches, preDelEdge + 1, 'DELETE /api/folders/:id must evict workspaces HTTP edge cache');
    assert.deepEqual(foldersListCache.get('ws:2:list:default'), [{ id: 20 }]);
    await getCachedWorkspaceSettingsBootstrap(sql, 2, { env: {} });
    assert.equal(state.wsSettingsReads[2], preDelWs2Settings);
  } finally {
    invalidateWorkspaceCaches(null);
    await invalidateEdgeCache();
    await app.close();
  }
}

export async function runTrendsAndTaxonomyCoherenceTests() {
  _resetCacheEpochsForTest();
  invalidateWorkspaceCaches(null);
  const state = createInitialFolderState(60);
  const sql = buildFolderWorkspaceMockSql(state);
  const app = await createPooledTestApp({ sql });
  let ws1TrendsEdge = 0;
  let ws1TaxEdge = 0;
  let ws2TaxEdge = 0;

  const seedTrendsAndTax = async () => {
    trendsCache.set('cozy kitchen_US', { old: true });
    scopedTaxonomyCache.set('ws:1:folder:10:tax', { ws: 1, f: 10 });
    scopedTaxonomyCache.set('ws:1:folder:11:tax', { ws: 1, f: 11 });
    scopedTaxonomyCache.set('ws:2:folder:20:tax', { ws: 2 });
    scopedTaxonomyCache.set('ws:1:kw:5:tax', { ws: 1 });
    scopedTaxonomyCache.set('ws:2:kw:6:tax', { ws: 2 });
    await getCachedOrFetch('ws:1:trends:cozy', async () => ({ v: ++ws1TrendsEdge }), 60_000, 60_000);
    await getCachedOrFetch('ws:1:taxonomy:folder:10', async () => ({ v: ++ws1TaxEdge }), 60_000, 60_000);
    await getCachedOrFetch('ws:2:taxonomy:folder:20', async () => ({ v: ++ws2TaxEdge }), 60_000, 60_000);
  };

  const probeEdgeCounters = async () => {
    await getCachedOrFetch('ws:1:trends:cozy', async () => ({ v: ++ws1TrendsEdge }), 60_000, 60_000);
    await getCachedOrFetch('ws:1:taxonomy:folder:10', async () => ({ v: ++ws1TaxEdge }), 60_000, 60_000);
    await getCachedOrFetch('ws:2:taxonomy:folder:20', async () => ({ v: ++ws2TaxEdge }), 60_000, 60_000);
  };

  try {
    // 1. Live POST /api/keywords/trends/refresh -> caches ws:1:<term> and evicts WS1 trends & taxonomy (preserving WS2)
    await seedTrendsAndTax();
    const [preTrEdge, preTaxEdge, preWs2Edge] = [ws1TrendsEdge, ws1TaxEdge, ws2TaxEdge];
    const mockTrendsJson = {
      term: 'cozy kitchen',
      term_stats: {
        'cozy kitchen': {
          weekly_change: 15, monthly_change: 40, yearly_change: 80,
          normalized_interest_scores: [
            { date: '2026-01-01', normalized_interest: 42 },
            { date: '2026-01-08', normalized_interest: 78 }
          ]
        }
      },
      related_terms: [],
      term_images: ['https://i.pinimg.com/736x/ab/cd/ef/abcdef.jpg']
    };
    await withMockedGlobalFetch(async () => new Response(JSON.stringify(mockTrendsJson), {
      status: 200, headers: { 'content-type': 'application/json' }
    }), async () => {
      const res = await app.inject({
        method: 'POST', url: '/api/keywords/trends/refresh', headers: WS_HEADERS(1),
        payload: { term: 'Cozy Kitchen', country: 'US' }
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().success, true);
    });
    assert.equal(trendsCache.get('cozy kitchen_US'), undefined, 'trends/refresh must evict stale trendsCache');
    assert.equal(scopedTaxonomyCache.get('ws:1:folder:10:tax'), undefined);
    assert.equal(scopedTaxonomyCache.get('ws:1:kw:5:tax'), undefined);
    assert.deepEqual(scopedTaxonomyCache.get('ws:2:folder:20:tax'), { ws: 2 });
    await probeEdgeCounters();
    assert.deepEqual([ws1TrendsEdge, ws1TaxEdge, ws2TaxEdge], [preTrEdge + 1, preTaxEdge + 1, preWs2Edge]);

    // 2. PATCH /api/folders/:id toggling taxonomy_scope_include_related -> evicts targeted folder & trends while isolating sibling WS1 folder/keyword & WS2
    await seedTrendsAndTax();
    const [preFTr, preFTax, preFWs2] = [ws1TrendsEdge, ws1TaxEdge, ws2TaxEdge];
    const fPatchRes = await app.inject({
      method: 'PATCH', url: '/api/folders/10', headers: WS_HEADERS(1),
      payload: { taxonomy_scope_include_related: false }
    });
    assert.equal(fPatchRes.statusCode, 200);
    assert.deepEqual([scopedTaxonomyCache.get('ws:1:folder:10:tax'), trendsCache.get('cozy kitchen_US')], [undefined, undefined]);
    assert.deepEqual(scopedTaxonomyCache.get('ws:1:folder:11:tax'), { ws: 1, f: 11 }, 'Folder-scoped taxonomy toggle must isolate sibling WS1 campaign');
    assert.deepEqual(scopedTaxonomyCache.get('ws:1:kw:5:tax'), { ws: 1 }, 'Folder-scoped taxonomy toggle must isolate WS1 keyword taxonomy');
    assert.deepEqual(scopedTaxonomyCache.get('ws:2:folder:20:tax'), { ws: 2 });
    await probeEdgeCounters();
    assert.deepEqual([ws1TrendsEdge, ws1TaxEdge, ws2TaxEdge], [preFTr + 1, preFTax + 1, preFWs2]);

    // 3. PATCH /api/workspaces/settings toggling taxonomy_scope_include_related -> evicts all WS1 trends & taxonomy (preserving WS2)
    await seedTrendsAndTax();
    workspaceSettingsBootstrapCache.set('ws:2:keep', { ok: 2 });
    state.wsTaxIncRel[1] = false;
    const [preWsTr, preWsTax, preWs2] = [ws1TrendsEdge, ws1TaxEdge, ws2TaxEdge];
    const wsPatchRes = await app.inject({
      method: 'PATCH', url: '/api/workspaces/settings', headers: WS_HEADERS(1),
      payload: { taxonomy_scope_include_related: false }
    });
    assert.equal(wsPatchRes.statusCode, 200);
    assert.deepEqual([scopedTaxonomyCache.get('ws:1:folder:10:tax'), scopedTaxonomyCache.get('ws:1:folder:11:tax'), scopedTaxonomyCache.get('ws:1:kw:5:tax'), trendsCache.get('cozy kitchen_US')], [undefined, undefined, undefined, undefined]);
    assert.deepEqual(scopedTaxonomyCache.get('ws:2:folder:20:tax'), { ws: 2 });
    assert.deepEqual(workspaceSettingsBootstrapCache.get('ws:2:keep'), { ok: 2 });
    await probeEdgeCounters();
    assert.deepEqual([ws1TrendsEdge, ws1TaxEdge, ws2TaxEdge], [preWsTr + 1, preWsTax + 1, preWs2]);
  } finally {
    invalidateWorkspaceCaches(null);
    await invalidateEdgeCache();
    await app.close();
  }
}

export async function runZeroStampedeGlobalSavesTests() {
  _resetCacheEpochsForTest();
  _resetBatchGlobalSavesRateLimitForTest();
  invalidateWorkspaceCaches(null);

  let returningRows = [];
  const unitSql = createMockSql((q) => {
    if (/UPDATE universal_master_pins/i.test(q)) {
      assert.match(q, /COALESCE\(ump\.url_global_saves,\s*0\)\s*<\s*dm\.max_count/i);
      assert.match(q, /RETURNING\s+ump\.pin_id/i);
      return returningRows;
    }
    return [];
  });
  assert.deepEqual(
    await persistUrlGlobalSavesWriteBack(unitSql, [{ url: 'https://example.com/post-a', count: 55 }]),
    { updatedCount: 0, pinIds: [] }
  );
  returningRows = [{ pin_id: '1001' }, { pin_id: '1002' }, { pin_id: '1001' }];
  assert.deepEqual(
    await persistUrlGlobalSavesWriteBack(unitSql, [{ url: 'https://example.com/post-a', count: 120 }]),
    { updatedCount: 2, pinIds: ['1001', '1002'] }
  );

  let dbWriteBackResult = [];
  const bgPromises = [];
  const routeSql = createMockSql((q) => {
    if (/FROM workspaces/i.test(q)) {
      return [
        { id: 1, name: 'WS1', slug: 'ws-1', icon: 'briefcase', is_default: true },
        { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false }
      ];
    }
    if (/UPDATE universal_master_pins/i.test(q)) return dbWriteBackResult;
    return [];
  });
  const ctx = { waitUntil: (p) => { bgPromises.push(Promise.resolve(p)); } };
  const app = await createPooledTestApp({ sql: routeSql, ctx });
  let ws1PinsEdge = 0;
  let ws1KwEdge = 0;
  let ws2PinsEdge = 0;

  try {
    pinDossierCache.set('ws:1:pin:1001', { saves: 10 });
    pinDossierCache.set('ws:2:pin:1001', { saves: 10 });
    pinDossierCache.set('ws:2:pin:9999', { saves: 99 });
    scopedTaxonomyCache.set('ws:1:kw:10', { v: 1 });
    scopedTaxonomyCache.set('ws:2:kw:20', { v: 2 });
    await getCachedOrFetch('ws:1:pins:list', async () => ({ v: ++ws1PinsEdge }), 60_000, 60_000);
    await getCachedOrFetch('ws:1:keywords:list', async () => ({ v: ++ws1KwEdge }), 60_000, 60_000);
    await getCachedOrFetch('ws:2:pins:list', async () => ({ v: ++ws2PinsEdge }), 60_000, 60_000);

    const [pinsEpBefore, kwEpBefore] = [getWorkspaceScopeEpoch(1, 'pins'), getWorkspaceScopeEpoch(1, 'keywords')];

    // Case A: 0 DB rows increased -> ZERO cache invalidation churn
    dbWriteBackResult = [];
    await withMockedGlobalFetch(async () => new Response(
      'receiveCount({"url":"https://example.com/unchanged","count":42})',
      { status: 200, headers: { 'content-type': 'application/javascript' } }
    ), async () => {
      const res = await app.inject({
        method: 'POST', url: '/api/urls/batch-global-saves', headers: WS_HEADERS(1),
        payload: { urls: ['https://example.com/unchanged'] }
      });
      assert.equal(res.statusCode, 200);
    });
    await Promise.all(bgPromises.splice(0));
    assert.deepEqual(pinDossierCache.get('ws:1:pin:1001'), { saves: 10 }, '0 increased rows must cause ZERO pinDossierCache churn');
    assert.deepEqual(scopedTaxonomyCache.get('ws:1:kw:10'), { v: 1 }, '0 increased rows must cause ZERO keyword churn');
    assert.deepEqual([getWorkspaceScopeEpoch(1, 'pins'), getWorkspaceScopeEpoch(1, 'keywords')], [pinsEpBefore, kwEpBefore]);
    await getCachedOrFetch('ws:1:pins:list', async () => ({ v: ++ws1PinsEdge }), 60_000, 60_000);
    await getCachedOrFetch('ws:1:keywords:list', async () => ({ v: ++ws1KwEdge }), 60_000, 60_000);
    assert.deepEqual([ws1PinsEdge, ws1KwEdge], [1, 1]);

    // Case B: 1 DB row increased -> evicts affected pin dossier + WS1 pins/keywords caches (preserving unaffected WS2)
    dbWriteBackResult = [{ pin_id: '1001' }];
    await withMockedGlobalFetch(async () => new Response(
      'receiveCount({"url":"https://example.com/rising","count":250})',
      { status: 200, headers: { 'content-type': 'application/javascript' } }
    ), async () => {
      const res = await app.inject({
        method: 'POST', url: '/api/urls/batch-global-saves', headers: WS_HEADERS(1),
        payload: { urls: ['https://example.com/rising'] }
      });
      assert.equal(res.statusCode, 200);
    });
    await Promise.all(bgPromises.splice(0));
    assert.equal(pinDossierCache.get('ws:1:pin:1001'), undefined);
    assert.equal(pinDossierCache.get('ws:2:pin:1001'), undefined);
    assert.deepEqual(pinDossierCache.get('ws:2:pin:9999'), { saves: 99 });
    assert.equal(scopedTaxonomyCache.get('ws:1:kw:10'), undefined);
    assert.deepEqual(scopedTaxonomyCache.get('ws:2:kw:20'), { v: 2 });
    assert.ok(getWorkspaceScopeEpoch(1, 'pins') > pinsEpBefore && getWorkspaceScopeEpoch(1, 'keywords') > kwEpBefore);
    await getCachedOrFetch('ws:1:pins:list', async () => ({ v: ++ws1PinsEdge }), 60_000, 60_000);
    await getCachedOrFetch('ws:1:keywords:list', async () => ({ v: ++ws1KwEdge }), 60_000, 60_000);
    await getCachedOrFetch('ws:2:pins:list', async () => ({ v: ++ws2PinsEdge }), 60_000, 60_000);
    assert.deepEqual([ws1PinsEdge, ws1KwEdge, ws2PinsEdge], [2, 2, 1]);
  } finally {
    invalidateWorkspaceCaches(null);
    await invalidateEdgeCache();
    await app.close();
  }
}

export async function runHarvesterAndWorkflowCallbackTests() {
  const sent = [];
  const fakeFetch = async (url, init) => {
    sent.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  };

  const targetedRes = await notifyVpsCacheInvalidate({
    appPublicUrl: 'https://app.hymum.com/', apiSecretKey: 'secret-key-track1',
    workspaceId: 3, folderId: 42, fetchImpl: fakeFetch, retryBaseMs: 0, logger: { log() {}, warn() {} }
  });
  assert.equal(targetedRes.ok, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, 'https://app.hymum.com/api/cache/invalidate');
  assert.equal(sent[0].body.scope, 'taxonomy');
  assert.deepEqual(sent[0].body.scopes, ['taxonomy', 'trends', 'folders', 'keywords', 'pins', 'newborn']);
  assert.equal(sent[0].body.workspace_id, 3);
  assert.equal(sent[0].body.folder_id, 42);

  const scheduledRes = await notifyVpsCacheInvalidate({
    appPublicUrl: 'https://app.hymum.com', apiSecretKey: 'secret-key-track1',
    workspaceId: null, fetchImpl: fakeFetch, retryBaseMs: 0, logger: { log() {}, warn() {} }
  });
  assert.equal(scheduledRes.ok, true);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].body.scopes, ['taxonomy', 'trends', 'folders', 'keywords', 'pins', 'newborn']);
  assert.equal(sent[1].body.workspace_id, 'all');
  assert.equal(sent[1].body.folder_id, undefined);

  const hygiene = verifyWorkflowVaultAndDualModeHygiene();
  assert.equal(hygiene.ok, true, `Workflow hygiene failed: ${hygiene.errors.join('; ')}`);
}
