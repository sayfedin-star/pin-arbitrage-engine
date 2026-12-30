/**
 * tests/75-phase2-infra-hygiene.test.mjs
 *
 * Pillar 2D (Post-Foundation Performance & Cache Hygiene) behavioral verification:
 * 1. DB Query Compilation Hygiene (`src/db/client.mjs`: default `jit: 'off'`, overrides, mock transparency)
 * 2. Credential Bootstrap Cache Eviction + Workspace Settings Taxonomy Eviction (`workspaces.mjs`, `ssr-bootstrap.mjs`, `cache-registry.mjs`)
 * 3. Newborn Mutation Folder Cache Eviction (staging, stage update, delete, orphan prune; WS2 isolation)
 * 4. Authenticated HTML Variance Header Symmetry (`Vary: Cookie, x-workspace-id, Accept-Encoding` on 200 & 304 GET/HEAD)
 * 5. Shared Trend Formatter Consolidation (Discovery Studio delegates strictly to `window.PAEFormatters.formatTrendDeltaPct`)
 * 6. Shared Cache & SSR Bootstrap Seams (prefix-safe folder eviction + `pin_graph_seeds_count` & `newborn_crawl_enabled` <= 3.5 KiB)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import vm from 'node:vm';

import { createSqlClient, getSqlClient } from '../src/db/client.mjs';
import { getWorkspaceScopeEpoch, _resetCacheEpochsForTest } from '../src/lib/cache-epochs.mjs';
import { crossoverCache, folderForceRefreshCooldown, scopedTaxonomyCache, scopedTaxonomyPinsCache, discoverCountsCache, folderDetailCache, foldersListCache, workspaceSettingsBootstrapCache, invalidateFolderCache, invalidateWorkspaceCaches, invalidateWorkspaceSettingsBootstrapCache } from '../src/lib/cache-registry.mjs';
import { invalidateEdgeCache } from '../src/http/security-and-response.mjs';
import { resolveAndAttachSsrBootstrap } from '../src/routes/ssr-bootstrap.mjs';
import { upsertStagedCandidatesBatch } from '../src/modules/newborn/harvester-db.mjs';
import { deleteNewbornRun } from '../src/modules/newborn/queries-runs.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getNewbornClientTrendsJs } from '../src/ui/newborn/newborn-client-trends.mjs';
import { TEST_API_KEY, createMockSql } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

const TEST_ENC_KEY = crypto.randomBytes(32).toString('base64');

function parseVarySet(headerVal) {
  return new Set(String(headerVal || '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean));
}

function extractBootstrapFromHtml(html) {
  const m = String(html || '').match(/<script>(window\.__PAE_SSR_BOOTSTRAP__=[\s\S]*?)<\/script>/);
  assert.ok(m, 'Expected inline __PAE_SSR_BOOTSTRAP__ script in SSR HTML');
  const sb = { window: {} };
  sb.globalThis = sb.window;
  new vm.Script(m[1]).runInNewContext(sb);
  return { payload: sb.window.__PAE_SSR_BOOTSTRAP__, bytes: Buffer.byteLength(m[0], 'utf8') };
}

function makeInfraStateSql(state) {
  const counts = { settingsWs1: 0, settingsWs2: 0, foldersWs1: 0, foldersWs2: 0 };
  const sql = createMockSql((q, vals) => {
    const isWs2 = vals.includes(2) || vals.includes(27);
    if (/FROM workspaces w/i.test(q)) {
      return [
        { id: 1, name: 'Workspace One', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
        { id: 2, name: 'Workspace Two', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
      ];
    }
    if (/FROM workspaces\b/i.test(q) && /WHERE id =/i.test(q)) {
      return Number(vals[0]) === 2
        ? [{ id: 2, name: 'Workspace Two', slug: 'ws-2', icon: 'flame', is_default: false }]
        : [{ id: 1, name: 'Workspace One', slug: 'default', icon: 'briefcase', is_default: true }];
    }
    if (/INSERT INTO workspace_cookie_pool\b/i.test(q)) {
      Object.assign(state, { ws1CookieEnc: vals.find((v) => typeof v === 'string' && v.startsWith('enc:v1:')) || null, ws1CookieHealth: 'untested', ws1CookieCheckedAt: null, ws1CookieLastError: null });
      return [{ id: 1, workspace_id: 1, label: vals[1] || '', is_enabled: true, cookie_health: 'untested', cookie_checked_at: null, cookie_last_error: null, auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0 }];
    }
    if (/DELETE FROM workspace_cookie_pool\b/i.test(q)) {
      Object.assign(state, { ws1CookieEnc: null, ws1CookieHealth: 'missing', ws1CookieCheckedAt: null, ws1CookieLastError: null });
      return [{ id: 1 }];
    }
    if (/UPDATE workspace_cookie_pool\b/i.test(q) && /cookie_health =/i.test(q)) {
      Object.assign(state, { ws1CookieHealth: typeof vals[0] === 'string' ? vals[0] : 'valid', ws1CookieCheckedAt: '2026-12-13T04:00:00.000Z', ws1CookieLastError: null });
      return [{ id: 1, workspace_id: 1, label: '', is_enabled: true, cookie_health: state.ws1CookieHealth, cookie_checked_at: state.ws1CookieCheckedAt, cookie_last_error: null, auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0 }];
    }
    if (/FROM workspace_cookie_pool\b/i.test(q)) {
      const poolWid = /WHERE id =/i.test(q) ? Number(vals[1]) : Number(vals[0]);
      if (poolWid === 2 || !state.ws1CookieEnc) return [];
      return [{ id: 1, workspace_id: 1, label: '', cookie_enc: state.ws1CookieEnc, cookie_fingerprint: null, is_enabled: true, cookie_health: state.ws1CookieHealth, cookie_checked_at: state.ws1CookieCheckedAt, cookie_last_error: state.ws1CookieLastError, auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0 }];
    }
    if (/INSERT INTO workspace_settings\b/i.test(q)) {
      state.ws1IncludeRelated = false;
      return [{
        workspace_id: 1, default_serp_top_n: 25, min_repin_count: 1500, max_pin_age_days: 30,
        taxonomy_refresh_days: 7, taxonomy_scope_include_related: false, pin_graph_rules: { engine_mode: 'seo_pure' }
      }];
    }
    if (/FROM workspace_settings\b/i.test(q)) {
      if (isWs2) {
        counts.settingsWs2 += 1;
        return [{
          workspace_id: 2, default_serp_top_n: 25, min_repin_count: 1500, max_pin_age_days: 30,
          guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: 4,
          taxonomy_refresh_days: 7, taxonomy_scope_include_related: true, pin_graph_rules: { engine_mode: 'seo_pure' }
        }];
      }
      counts.settingsWs1 += 1;
      return [{
        workspace_id: 1, default_serp_top_n: 25, min_repin_count: 1500, max_pin_age_days: 30,
        guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: 4,
        taxonomy_refresh_days: 7, taxonomy_scope_include_related: state.ws1IncludeRelated, pin_graph_rules: { engine_mode: 'seo_pure' }
      }];
    }
    if (/UPDATE workspace_newborn_pins\b/i.test(q)) return [{ pin_id: '900000001234', stage: 'watchlist' }];
    if (/DELETE FROM workspace_newborn_pins\b/i.test(q)) return [{ pin_id: '900000001234' }];
    if (/FROM newborn_runs\b/i.test(q) && /SELECT id, status, workspace_id/i.test(q)) return [{ id: 501, status: 'completed', workspace_id: 1 }];
    if (/SELECT pin_id FROM newborn_run_candidates\b/i.test(q)) return [{ pin_id: '900000001234' }];
    if (/DELETE FROM newborn_runs\b/i.test(q)) return [{ id: 501 }];
    if (/INSERT INTO folder_summary_stats\b/i.test(q)) return [];
    if (/FROM keyword_folders\b/i.test(q)) {
      if (isWs2) {
        counts.foldersWs2 += 1;
        return [{ id: 27, workspace_id: 2, name: 'WS2 Camp', color: '#0f172a', icon: 'folder', keyword_count: 3, creator_count: 1, pin_graph_seeds_count: 4, effective_serp_top_n: 25, newborn_crawl_enabled: true, metadata: {} }];
      }
      counts.foldersWs1 += 1;
      return [{ id: 7, workspace_id: 1, name: state.ws1FolderName, color: '#334155', icon: 'folder', keyword_count: 2, creator_count: 1, pin_graph_seeds_count: state.ws1SeedsCount, effective_serp_top_n: 25, newborn_crawl_enabled: state.ws1NewbornEnabled, metadata: {} }];
    }
    return [];
  });
  return { sql, counts };
}

describe('75. Phase 2 Pillar 2D — Performance, DB JIT & Cache Hygiene', () => {
  it('1. disables PostgreSQL JIT by default in createSqlClient while preserving overrides and mock transparency', async () => {
    const prevPgJit = process.env.PG_JIT;
    delete process.env.PG_JIT;
    const defaultClient = createSqlClient('postgres://pae_test:secret@127.0.0.1:5432/pae_test_db', { max: 1 });
    const workerClient = createSqlClient('postgres://pae_test:secret@10.0.0.5:5432/pae_test_db?sslmode=require', { max: 2, connection: { application_name: 'pae-fleet-worker' } });
    const explicitOnClient = createSqlClient('postgres://pae_test:secret@127.0.0.1:5432/pae_test_db', { max: 1, connection: { jit: 'on' } });
    const blankJitClient = createSqlClient('postgres://pae_test:secret@127.0.0.1:5432/pae_test_db', { max: 1, connection: { jit: '' } });
    process.env.PG_JIT = 'on';
    const envOnClient = createSqlClient('postgres://pae_test:secret@127.0.0.1:5432/pae_test_db', { max: 1 });
    if (prevPgJit === undefined) delete process.env.PG_JIT;
    else process.env.PG_JIT = prevPgJit;
    try {
      assert.equal(defaultClient.options?.connection?.jit, 'off', 'Default direct/tunnel PG client must disable JIT');
      assert.equal(workerClient.options?.connection?.jit, 'off', 'CLI fleet worker client must default JIT off');
      assert.equal(workerClient.options?.connection?.application_name, 'pae-fleet-worker');
      assert.equal(explicitOnClient.options?.connection?.jit, 'on', 'Explicit connection.jit override must be honored');
      assert.equal(blankJitClient.options?.connection?.jit, 'off', 'Blank connection.jit must fall back to off');
      assert.equal(envOnClient.options?.connection?.jit, 'on', 'Explicit PG_JIT env override must be honored');
      const mockSql = createMockSql(() => [{ ok: 1 }]);
      assert.equal(getSqlClient({ SQL_CLIENT: mockSql }), mockSql, 'getSqlClient must return injected SQL_CLIENT transparently');
    } finally {
      await Promise.all([defaultClient, workerClient, explicitOnClient, blankJitClient, envOnClient].map((c) => c.end({ timeout: 1 }).catch(() => {})));
    }
  });

  it('2. evicts workspace-settings SSR bootstrap on cookie save/test/clear and evicts taxonomy caches on settings patch without WS2 bleed', async () => {
    invalidateWorkspaceCaches(null);
    await invalidateEdgeCache();
    _resetCacheEpochsForTest();

    const rawSecretCookie = '_pinterest_sess=TOP_SECRET_SESSION_TOKEN_9876543210; csrftoken=csrf_secret_abc12345';
    const state = {
      ws1CookieEnc: null, ws1CookieHealth: 'missing', ws1CookieCheckedAt: null, ws1CookieLastError: null,
      ws1IncludeRelated: true, ws1FolderName: 'WS1 Camp 7', ws1SeedsCount: 6, ws1NewbornEnabled: false
    };
    const { sql, counts } = makeInfraStateSql(state);
    const app = await createPooledTestApp({
      sql,
      env: { COOKIE_ENCRYPTION_KEY: TEST_ENC_KEY, PINTEREST_COOKIE_PROBE_FN: async () => ({ valid: true, inconclusive: false, status: 200 }) }
    });
    const hWs1 = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
    const hWs2 = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' };

    try {
      const disc1Cold = await app.inject({ method: 'GET', url: '/discover', headers: hWs1 });
      const disc2Cold = await app.inject({ method: 'GET', url: '/discover', headers: hWs2 });
      assert.equal(disc1Cold.statusCode, 200);
      assert.equal(disc2Cold.statusCode, 200);
      assert.equal(extractBootstrapFromHtml(disc1Cold.body).payload.slices.workspace_settings.cookie_status.has_cookie, false);

      const s1Warm = counts.settingsWs1;
      const s2Warm = counts.settingsWs2;
      assert.equal((await app.inject({ method: 'GET', url: '/discover', headers: hWs1 })).statusCode, 200);
      assert.equal(counts.settingsWs1, s1Warm, 'Warm /discover SSR hit must execute 0 extra settings SQL');

      // POST /api/workspaces/cookies
      const saveRes = await app.inject({ method: 'POST', url: '/api/workspaces/cookies', headers: hWs1, payload: { cookie: rawSecretCookie } });
      assert.equal(saveRes.statusCode, 201);
      assert.match(String(saveRes.headers['cache-control'] || ''), /no-store/i);
      assert.equal(saveRes.body.includes('TOP_SECRET_SESSION_TOKEN') || saveRes.body.includes('enc:v1:'), false);

      const disc1AfterSave = await app.inject({ method: 'GET', url: '/discover', headers: hWs1 });
      assert.ok(counts.settingsWs1 > s1Warm, 'POST /api/workspaces/cookies must evict WS1 workspaceSettingsBootstrapCache');
      const saveBoot = extractBootstrapFromHtml(disc1AfterSave.body).payload.slices.workspace_settings.cookie_status;
      assert.equal(saveBoot.has_cookie, true);
      assert.equal(saveBoot.cookie_health, 'untested');
      assert.equal(disc1AfterSave.body.includes('TOP_SECRET_SESSION_TOKEN') || disc1AfterSave.body.includes('enc:v1:'), false);
      assert.equal((await app.inject({ method: 'GET', url: '/discover', headers: hWs2 })).statusCode, 200);
      assert.equal(counts.settingsWs2, s2Warm, 'WS1 cookie save must NOT evict WS2 bootstrap cache');

      // POST /api/workspaces/cookies/test
      const s1PreProbe = counts.settingsWs1;
      const probeRes = await app.inject({ method: 'POST', url: '/api/workspaces/cookies/test', headers: hWs1, payload: { execution_mode: 'direct' } });
      assert.equal(probeRes.statusCode, 200);
      assert.match(String(probeRes.headers['cache-control'] || ''), /no-store/i);
      const disc1AfterProbe = await app.inject({ method: 'GET', url: '/discover', headers: hWs1 });
      assert.ok(counts.settingsWs1 > s1PreProbe, 'POST /api/workspaces/cookies/test must evict WS1 bootstrap cache');
      assert.equal(extractBootstrapFromHtml(disc1AfterProbe.body).payload.slices.workspace_settings.cookie_status.cookie_health, 'valid');

      // DELETE /api/workspaces/cookies
      const s1PreDel = counts.settingsWs1;
      const delRes = await app.inject({ method: 'DELETE', url: '/api/workspaces/cookies', headers: hWs1 });
      assert.equal(delRes.statusCode, 200);
      assert.match(String(delRes.headers['cache-control'] || ''), /no-store/i);
      const disc1AfterDel = await app.inject({ method: 'GET', url: '/discover', headers: hWs1 });
      assert.ok(counts.settingsWs1 > s1PreDel, 'DELETE /api/workspaces/cookies must evict WS1 bootstrap cache');
      const delBoot = extractBootstrapFromHtml(disc1AfterDel.body).payload.slices.workspace_settings.cookie_status;
      assert.equal(delBoot.has_cookie, false);
      assert.equal(delBoot.cookie_health, 'missing');
      assert.equal((await app.inject({ method: 'GET', url: '/discover', headers: hWs2 })).statusCode, 200);
      assert.equal(counts.settingsWs2, s2Warm, 'WS1 cookie delete must NOT evict WS2 bootstrap cache');

      // PATCH /api/workspaces/settings evicts WS1 scoped taxonomy caches + bumps taxonomy epoch without WS2 bleed
      scopedTaxonomyCache.set('ws:1:folder:7:tax:all:rel:1', { ws: 1 });
      scopedTaxonomyPinsCache.set('ws:1:folder:7:taxpins:all', { ws: 1 });
      scopedTaxonomyCache.set('ws:1:kw:11:tax:all:rel:1', { ws: 1 });
      scopedTaxonomyPinsCache.set('ws:1:kw:11:taxpins:all', { ws: 1 });
      scopedTaxonomyCache.set('ws:2:folder:27:tax:all:rel:1', { ws: 2 });
      scopedTaxonomyCache.set('ws:2:kw:22:tax:all:rel:1', { ws: 2 });
      const ws1TaxPre = getWorkspaceScopeEpoch(1, 'taxonomy');
      const ws2TaxPre = getWorkspaceScopeEpoch(2, 'taxonomy');

      const patchRes = await app.inject({ method: 'PATCH', url: '/api/workspaces/settings', headers: hWs1, payload: { taxonomy_scope_include_related: false } });
      assert.equal(patchRes.statusCode, 200);
      assert.match(String(patchRes.headers['cache-control'] || ''), /no-store/i);
      assert.deepEqual([
        scopedTaxonomyCache.get('ws:1:folder:7:tax:all:rel:1'),
        scopedTaxonomyPinsCache.get('ws:1:folder:7:taxpins:all'),
        scopedTaxonomyCache.get('ws:1:kw:11:tax:all:rel:1'),
        scopedTaxonomyPinsCache.get('ws:1:kw:11:taxpins:all')
      ], [undefined, undefined, undefined, undefined]);
      assert.ok(getWorkspaceScopeEpoch(1, 'taxonomy') > ws1TaxPre);
      assert.deepEqual(scopedTaxonomyCache.get('ws:2:folder:27:tax:all:rel:1'), { ws: 2 });
      assert.deepEqual(scopedTaxonomyCache.get('ws:2:kw:22:tax:all:rel:1'), { ws: 2 });
      assert.equal(getWorkspaceScopeEpoch(2, 'taxonomy'), ws2TaxPre);

      workspaceSettingsBootstrapCache.set('ws:1:sql:99:settings', { ws: 1 });
      workspaceSettingsBootstrapCache.set('ws:2:sql:99:settings', { ws: 2 });
      invalidateWorkspaceSettingsBootstrapCache(1);
      assert.equal(workspaceSettingsBootstrapCache.get('ws:1:sql:99:settings'), undefined);
      assert.deepEqual(workspaceSettingsBootstrapCache.get('ws:2:sql:99:settings'), { ws: 2 });
    } finally {
      invalidateWorkspaceCaches(null);
      await app.close();
    }
  });

  it('3. evicts affected workspace folder list & detail caches on newborn stage, update, delete, and orphan-prune mutations without WS2 bleed', async () => {
    invalidateWorkspaceCaches(null);
    await invalidateEdgeCache();

    const state = {
      ws1CookieEnc: null, ws1CookieHealth: 'missing', ws1CookieCheckedAt: null, ws1CookieLastError: null,
      ws1IncludeRelated: true, ws1FolderName: 'WS1 Camp 7', ws1SeedsCount: 2, ws1NewbornEnabled: true
    };
    const { sql, counts } = makeInfraStateSql(state);
    const app = await createPooledTestApp({ sql });
    const hWs1 = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
    const hWs2 = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' };

    const warmFolders = async () => {
      for (const [u, h] of [['/api/folders', hWs1], ['/api/folders/7', hWs1], ['/api/folders', hWs2], ['/api/folders/27', hWs2]]) {
        assert.equal((await app.inject({ method: 'GET', url: u, headers: h })).statusCode, 200);
      }
    };

    try {
      // A. Candidate staging via upsertStagedCandidatesBatch
      await warmFolders();
      folderDetailCache.set('ws:1:folder:70:sql:1', { id: 70 });
      crossoverCache.set('ws:1:folder:7', { v: 10 });
      crossoverCache.set('ws:1:folder:7:view:24h:p1', { page: 1 });
      crossoverCache.set('ws:1:folder:70:view:24h:p1', { page: 70 });
      const ws1PreStage = counts.foldersWs1;
      const ws2PreStage = counts.foldersWs2;

      const staged = await upsertStagedCandidatesBatch(sql, [{ pin_id: '900000001234', title: 'Staged Pin', save_count: 50, repin_count: 20 }], { workspaceId: 1, folderId: 7 });
      assert.equal(staged.upserted, 1);
      assert.equal(crossoverCache.get('ws:1:folder:7'), undefined);
      assert.equal(crossoverCache.get('ws:1:folder:7:view:24h:p1'), undefined);
      assert.deepEqual(folderDetailCache.get('ws:1:folder:70:sql:1'), { id: 70 });
      assert.deepEqual(crossoverCache.get('ws:1:folder:70:view:24h:p1'), { page: 70 });
      await warmFolders();
      assert.ok(counts.foldersWs1 >= ws1PreStage + 2, `Staging candidates must evict WS1 folder list & detail caches (got ${counts.foldersWs1}, pre=${ws1PreStage}, ws2=${counts.foldersWs2})`);
      assert.equal(counts.foldersWs2, ws2PreStage, 'WS1 staging must NOT evict WS2 folder caches');

      // B. Pre-flight invalid stage (400) must NOT evict warm caches
      const ws1PreBad = counts.foldersWs1;
      assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/candidates/stage', headers: hWs1, payload: { pin_ids: ['900000001234'], stage: 'invalid_stage' } })).statusCode, 400);
      assert.equal((await app.inject({ method: 'GET', url: '/api/folders/7', headers: hWs1 })).statusCode, 200);
      assert.equal(counts.foldersWs1, ws1PreBad, '400 invalid stage must NOT evict folder caches');

      // C. Stage POST
      for (const req of [
        { method: 'POST', url: '/api/newborn/candidates/stage', payload: { pin_ids: ['900000001234'], stage: 'watchlist' } }
      ]) {
        await warmFolders();
        const f1Pre = counts.foldersWs1;
        const f2Pre = counts.foldersWs2;
        assert.equal((await app.inject({ ...req, headers: hWs1 })).statusCode, 200);
        await warmFolders();
        assert.ok(counts.foldersWs1 >= f1Pre + 2, `${req.method} ${req.url} must evict WS1 foldersListCache & folderDetailCache`);
        assert.equal(counts.foldersWs2, f2Pre, `${req.method} ${req.url} must NOT evict WS2 folder caches`);
      }

      // D. Run deletion pruning orphan candidates evicts WS1 folder caches without WS2 bleed
      const f1PreRun = counts.foldersWs1;
      const f2PreRun = counts.foldersWs2;
      const runDel = await deleteNewbornRun(sql, 501, { workspaceId: 1 });
      assert.equal(runDel.ok, true);
      assert.equal(runDel.orphans_pruned, 1);
      await warmFolders();
      assert.ok(counts.foldersWs1 >= f1PreRun + 2, 'Orphan-pruning run deletion must evict WS1 folder caches');
      assert.equal(counts.foldersWs2, f2PreRun, 'WS1 run deletion must NOT evict WS2 folder caches');
    } finally {
      invalidateWorkspaceCaches(null);
      await app.close();
    }
  });

  it('4. enforces Vary: Cookie, x-workspace-id, Accept-Encoding on authenticated SSR HTML 200 & 304 GET/HEAD', async () => {
    invalidateWorkspaceCaches(null);
    const { sql } = makeInfraStateSql({
      ws1CookieEnc: null, ws1CookieHealth: 'missing', ws1CookieCheckedAt: null, ws1CookieLastError: null,
      ws1IncludeRelated: true, ws1FolderName: 'WS1 Camp 7', ws1SeedsCount: 5, ws1NewbornEnabled: false
    });
    const app = await createPooledTestApp({ sql });
    const hWs1 = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' };
    const hWs2 = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' };

    try {
      for (const url of ['/radar', '/discover', '/watchlist', '/settings', '/creators', '/pin/900000001234', '/campaigns', '/campaigns/7', '/campaigns/7/keywords', '/domains', '/keywords']) {
        const res = await app.inject({ method: 'GET', url, headers: hWs1 });
        assert.equal(res.statusCode, 200, `GET ${url} expected 200`);
        const v200 = parseVarySet(res.headers.vary);
        assert.equal(v200.has('cookie') && v200.has('x-workspace-id') && v200.has('accept-encoding'), true, `GET ${url} Vary missing required tokens: ${res.headers.vary}`);
        const etag = res.headers.etag;
        assert.match(String(etag || ''), /^W\/"[a-f0-9]{64}"$/);
        for (const method of ['GET', 'HEAD']) {
          const r304 = await app.inject({ method, url, headers: { ...hWs1, 'if-none-match': etag } });
          assert.equal(r304.statusCode, 304, `${method} 304 ${url} expected 304`);
          const v304 = parseVarySet(r304.headers.vary);
          assert.equal(v304.has('cookie') && v304.has('x-workspace-id') && v304.has('accept-encoding'), true, `${method} 304 ${url} Vary missing tokens: ${r304.headers.vary}`);
        }
      }

      const ssrWs1 = await app.inject({ method: 'GET', url: '/campaigns/7/keywords', headers: hWs1 });
      const ssrWs2 = await app.inject({ method: 'GET', url: '/campaigns/7/keywords', headers: { ...hWs2, 'if-none-match': ssrWs1.headers.etag } });
      assert.equal(ssrWs2.statusCode, 200, 'Switching x-workspace-id on SSR page must bust ETag');
      assert.notEqual(ssrWs2.headers.etag, ssrWs1.headers.etag);
      assert.equal(extractBootstrapFromHtml(ssrWs2.body).payload.workspace_id, 2);

      const loginRes = await app.inject({ method: 'GET', url: '/login' });
      assert.equal(loginRes.statusCode, 200);
      assert.match(String(loginRes.headers['cache-control'] || ''), /no-store/i);
      const shellRes = await app.inject({ method: 'GET', url: '/pae-shell.js' });
      assert.equal(parseVarySet(shellRes.headers.vary).has('x-workspace-id'), false, 'Static /pae-shell.js must not vary on x-workspace-id');
    } finally {
      invalidateWorkspaceCaches(null);
      await app.close();
    }
  });

  it('5. routes Discovery Studio formatTrendDeltaPct strictly through shared PAEFormatters with 0 duplicated zero-baseline logic', () => {
    assert.equal(getNewbornClientTrendsJs().includes('1000000000'), false, 'newborn-client-trends must have zero inline 1000000000 check');
    assert.equal(getNewbornClientTrendsJs().includes('+10,000%+'), false, 'newborn-client-trends must have zero inline +10,000%+ literal');

    const sandbox = { window: {}, document: { documentElement: { classList: { contains: () => false } } }, URL, URLSearchParams };
    sandbox.globalThis = sandbox.window;
    vm.runInNewContext(PAE_SHELL_TEXT, sandbox);
    vm.runInNewContext(getClientJsAsset('newborn').code, sandbox);

    const appInst = vm.runInNewContext("newbornStudioApp('', 'trends')", sandbox);
    const F = sandbox.window.PAEFormatters;
    for (const key of ['formatTrendDeltaPct', 'formatSignedPct', 'formatSignedDelta', 'formatNumber', 'formatCeilingMetric', 'keywordHref']) {
      assert.equal(typeof F[key], 'function', `PAEFormatters must preserve export ${key}`);
    }
    assert.equal(getNewbornClientTrendsJs().includes('formatTrendDeltaPct'), false, 'newborn-client-trends must not shadow createStudioBaseMethods formatTrendDeltaPct');
    assert.deepEqual(
      [1000000000, Infinity, 'Infinity', 10000, 28400, -15, null].map((v) => appInst.formatTrendDeltaPct(v)),
      ['+10,000%+', '+10,000%+', '+10,000%+', '+10,000%', '+28,400%', '-15%', '\u2014']
    );

    let spyCalls = 0;
    const origFn = sandbox.window.PAE.formatTrendDeltaPct;
    assert.equal(origFn, F.formatTrendDeltaPct, 'window.PAE.formatTrendDeltaPct must reference canonical PAEFormatters.formatTrendDeltaPct');
    sandbox.window.PAE.formatTrendDeltaPct = (val) => { spyCalls += 1; return origFn(val); };
    assert.equal(appInst.formatTrendDeltaPct(1000000000), '+10,000%+');
    assert.equal(spyCalls, 1, 'Discovery Studio formatTrendDeltaPct must delegate directly through window.PAE studio base mixin');

    assert.equal(appInst.formatBoardUrl('/chef/pasta-ideas/'), 'https://www.pinterest.com/chef/pasta-ideas/');
    assert.deepEqual({ ...appInst.getAuthHeaders({ 'x-api-key': 'secret', Accept: 'application/json' }) }, { Accept: 'application/json' });
  });

  it('6. enforces prefix-safe folder cache invalidation and exposes pin_graph_seeds_count & newborn_crawl_enabled in <= 3.5 KiB SSR bootstrap', async () => {
    invalidateWorkspaceCaches(null);

    crossoverCache.set('ws:1:folder:7', { base: 7 });
    crossoverCache.set('ws:1:folder:7:view:24h:p1', { derived: 7 });
    crossoverCache.set('ws:1:folder:70', { base: 70 });
    crossoverCache.set('ws:1:folder:70:view:24h:p1', { derived: 70 });
    crossoverCache.set('ws:2:folder:7', { ws2: 7 });
    crossoverCache.set('ws:2:folder:7:view:24h:p1', { ws2Derived: 7 });
    discoverCountsCache.set('ws:1:discover-counts:7:sql:1', { golden_pins_count: 1 });
    discoverCountsCache.set('ws:1:discover-counts:0:sql:1', { golden_pins_count: 3 });
    discoverCountsCache.set('ws:1:discover-counts:70:sql:1', { golden_pins_count: 9 });
    discoverCountsCache.set('ws:2:discover-counts:7:sql:1', { golden_pins_count: 2 });
    folderForceRefreshCooldown.set('ws:1:folder:7', true);
    folderForceRefreshCooldown.set('ws:1:folder:7:view:24h', true);
    folderForceRefreshCooldown.set('ws:1:folder:70:view:24h', true);
    foldersListCache.set('ws:1:sql:1:list:selector:default', [{ id: 7 }]);
    foldersListCache.set('ws:2:sql:1:list:selector:default', [{ id: 27 }]);

    invalidateFolderCache(7, 1);
    assert.deepEqual([
      crossoverCache.get('ws:1:folder:7'), crossoverCache.get('ws:1:folder:7:view:24h:p1'),
      discoverCountsCache.get('ws:1:discover-counts:7:sql:1'), discoverCountsCache.get('ws:1:discover-counts:0:sql:1'),
      folderForceRefreshCooldown.get('ws:1:folder:7'), folderForceRefreshCooldown.get('ws:1:folder:7:view:24h'),
      foldersListCache.get('ws:1:sql:1:list:selector:default')
    ], [undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
    assert.deepEqual([
      discoverCountsCache.get('ws:1:discover-counts:70:sql:1'), discoverCountsCache.get('ws:2:discover-counts:7:sql:1'),
      crossoverCache.get('ws:1:folder:70'), crossoverCache.get('ws:1:folder:70:view:24h:p1'),
      folderForceRefreshCooldown.get('ws:1:folder:70:view:24h'), crossoverCache.get('ws:2:folder:7'),
      crossoverCache.get('ws:2:folder:7:view:24h:p1'), foldersListCache.get('ws:2:sql:1:list:selector:default')
    ], [{ golden_pins_count: 9 }, { golden_pins_count: 2 }, { base: 70 }, { derived: 70 }, true, { ws2: 7 }, { ws2Derived: 7 }, [{ id: 27 }]]);

    // Workspace-less invalidateFolderCache(7) evicts WS1+WS2 folder 7 exact & derived keys while sparing folder 70
    crossoverCache.set('ws:1:folder:7:view:3d:p2', { p: 2 });
    invalidateFolderCache(7);
    assert.deepEqual([crossoverCache.get('ws:1:folder:7:view:3d:p2'), crossoverCache.get('ws:2:folder:7'), crossoverCache.get('ws:2:folder:7:view:24h:p1')], [undefined, undefined, undefined]);
    assert.deepEqual(crossoverCache.get('ws:1:folder:70'), { base: 70 });
    assert.deepEqual(crossoverCache.get('ws:1:folder:70:view:24h:p1'), { derived: 70 });

    // SSR bootstrap folder slice exposes pin_graph_seeds_count + newborn_crawl_enabled and honors <= 3.5 KiB cap
    invalidateWorkspaceCaches(null);
    const seedSelectors = [
      { id: 7, name: 'Seeded Camp', color: '#334155', icon: 'folder', keyword_count: 5, creator_count: 2, pin_graph_seeds_count: 14, effective_serp_top_n: 25, newborn_crawl_enabled: false },
      { id: 8, name: 'Default Camp', color: '#0f172a', icon: 'folder', keyword_count: 1, creator_count: 0, pin_graph_seeds_count: -3, effective_serp_top_n: 30, newborn_crawl_enabled: true }
    ];
    const smallSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 2 }];
      if (/FROM workspace_settings\b/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 25, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true, pin_graph_rules: {}, has_cookie: false }];
      return [];
    });
    const directBoot = await resolveAndAttachSsrBootstrap({
      sql: smallSql, request: { url: '/campaigns/7/keywords', authMode: 'api_key', headers: { 'x-workspace-id': '1' } },
      env: {}, routeKind: 'campaign_keywords', listFolderSelectorsFn: async () => seedSelectors
    });
    assert.deepEqual(directBoot.slices.folders.folders.map((f) => [f.id, f.pin_graph_seeds_count, f.newborn_crawl_enabled]), [[7, 14, false], [8, 0, true]]);

    const folders35 = Array.from({ length: 35 }, (_, i) => ({
      id: i + 1, workspace_id: 1, name: `Campaign Niche Portfolio Folder ${String(i + 1).padStart(2, '0')} Long Title`,
      color: '#334155', icon: 'folder', keyword_count: 18 + i, creator_count: 4, pin_graph_seeds_count: 10 + i,
      effective_serp_top_n: 25, newborn_crawl_enabled: i % 2 === 0
    }));
    const stressSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 35 }];
      if (/FROM workspace_settings\b/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 25, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true, pin_graph_rules: {}, has_cookie: false }];
      if (/FROM keyword_folders\b/i.test(q)) return folders35;
      return [];
    });
    const stressApp = await createPooledTestApp({ sql: stressSql });
    const auth = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' };
    try {
      for (const url of ['/campaigns/1/keywords', '/keywords', '/pin/900000001234', '/campaigns/1']) {
        const res = await stressApp.inject({ method: 'GET', url, headers: auth });
        assert.equal(res.statusCode, 200);
        const { bytes } = extractBootstrapFromHtml(res.body);
        assert.ok(bytes <= 3584, `35-campaign stress ${url} bootstrap (${bytes} B) must stay strictly <= 3,584 B`);
      }
    } finally {
      invalidateWorkspaceCaches(null);
      await stressApp.close();
    }
  });
});
