/**
 * tests/helpers/t70-wave2b-cache-ssr-tests.mjs
 *
 * Wave 2.0-B behavioral verification for:
 * - Folder & Workspace in-memory caching (0 warm SQL) + complete deterministic WS1 mutation
 *   eviction without cross-tenant WS2 bleed (create/update/delete folder, keyword link/unlink,
 *   workspace rename, workspace settings patch).
 * - Cache-backed byte-bounded SSR bootstrap hydration (sync builders, 0 warm SSR SQL,
 *   null/failing/partial DB degradation, XSS script-breakout + U+2028/U+2029 escaping + vm.Script,
 *   zero secrets, /login zero bootstrap, 35-folder stress byte caps across all studios).
 * Zero `node:fs` reads, zero public IPv4 dials.
 */

import assert from 'node:assert/strict';
import vm from 'node:vm';

import { invalidateEdgeCache } from '../../src/http/security-and-response.mjs';
import { invalidateWorkspaceCaches } from '../../src/lib/cache-registry.mjs';
import { getCachedWorkspaceSettingsBootstrap } from '../../src/routes/workspaces-settings-payload.mjs';
import { renderSharedDocumentHead } from '../../src/ui/shared-head.mjs';
import { getDashboardHtml } from '../../src/ui/dashboard/index.mjs';
import { getKeywordsPageHtml } from '../../src/ui/keywords/index.mjs';
import { getPinDetailPageHtml } from '../../src/ui/pin-details/index.mjs';
import { getCampaignFoldersPageHtml } from '../../src/ui/folders/index.mjs';
import { getDomainsPageHtml } from '../../src/ui/domains/index.mjs';
import { getNewbornPageHtml } from '../../src/ui/newborn/index.mjs';
import { getRadarPageHtml } from '../../src/ui/radar/index.mjs';
import { getWatchlistPageHtml } from '../../src/ui/watchlist/index.mjs';
import { getSettingsPageHtml } from '../../src/ui/settings/index.mjs';
import { getLoginPageHtml } from '../../src/ui/login/index.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './mock-harness.mjs';

function makeDualWorkspaceCacheSql(state) {
  const counts = { workspaces: 0, settingsWs1: 0, settingsWs2: 0, foldersWs1: 0, foldersWs2: 0, total: 0 };
  const sql = createMockSql((q, vals) => {
    counts.total += 1;
    const isWs2 = vals.includes(2) || vals.includes(27);

    if (/UPDATE workspaces\b/i.test(q)) {
      const nextName = vals.find((v) => typeof v === 'string' && v.startsWith('WS1 Renamed'));
      if (nextName) state.ws1Name = nextName;
      return [{ id: 1, name: state.ws1Name, slug: 'default', icon: 'briefcase', is_default: true }];
    }
    if (/FROM workspaces w/i.test(q)) {
      counts.workspaces += 1;
      return [
        { id: 1, name: state.ws1Name, slug: 'default', icon: 'briefcase', is_default: true, campaign_count: state.ws1Folders.length },
        { id: 2, name: 'Workspace Two', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: state.ws2Folders.length }
      ];
    }
    if (/FROM workspaces\b/i.test(q) && /WHERE id =/i.test(q)) {
      const wid = Number(vals[0]);
      if (wid === 1) return [{ id: 1, name: state.ws1Name, slug: 'default', is_default: true }];
      if (wid === 2) return [{ id: 2, name: 'Workspace Two', slug: 'ws-2', is_default: false }];
      return [];
    }
    if (/INSERT INTO workspace_settings\b/i.test(q)) {
      state.ws1TopN = 35;
      return [{
        workspace_id: 1, default_serp_top_n: state.ws1TopN, min_repin_count: 5, min_save_count: 10,
        max_pin_age_days: 30, extraction_targets: {}, pin_graph_rules: {}, has_cookie: false
      }];
    }
    if (/FROM workspace_settings\b/i.test(q)) {
      if (isWs2) counts.settingsWs2 += 1;
      else counts.settingsWs1 += 1;
      return [{
        workspace_id: isWs2 ? 2 : 1,
        default_serp_top_n: isWs2 ? 25 : state.ws1TopN,
        min_repin_count: 5, min_save_count: 10, max_pin_age_days: 30,
        extraction_targets: { boards: { max_boards: 10, enabled: true } },
        pin_graph_rules: { min_repins: 200, max_pages: 20, auto_trigger_enabled: false },
        has_cookie: false, cookie_health: 'missing', pinterest_cookie_enc: null
      }];
    }
    if (/INSERT INTO keyword_folders\b/i.test(q)) {
      const created = { id: 88, workspace_id: 1, name: 'New WS1 Camp', description: '', color: '#334155', icon: 'folder', metadata: {}, keyword_count: 0, creator_count: 0 };
      state.ws1Folders.push(created);
      return [created];
    }
    if (/UPDATE keyword_folders\b/i.test(q)) {
      const f = state.ws1Folders.find((x) => x.id === 7);
      if (f) f.name = 'Updated WS1 Camp';
      return f ? [f] : [];
    }
    if (/DELETE FROM keyword_folders\b/i.test(q)) {
      state.ws1Folders = state.ws1Folders.filter((x) => x.id !== 88);
      return [{ id: 88, workspace_id: 1, name: 'New WS1 Camp' }];
    }
    if (/INSERT INTO keyword_folder_items\b/i.test(q)) return [{ folder_id: 7, keyword_id: 11 }];
    if (/DELETE FROM keyword_folder_items\b/i.test(q)) return [{ folder_id: 7, keyword_id: 11 }];
    if (/FROM keyword_folders\b/i.test(q)) {
      if (isWs2) {
        counts.foldersWs2 += 1;
        return state.ws2Folders.map((f) => ({ ...f }));
      }
      counts.foldersWs1 += 1;
      return state.ws1Folders.map((f) => ({ ...f }));
    }
    if (/FROM tracked_keywords\b/i.test(q) || /FROM workspace_keywords\b/i.test(q)) {
      return [{ id: 11, keyword_id: 11, keyword: 'boho lamp', canonical_keyword: 'boho-lamp' }];
    }
    return [];
  });
  return { sql, counts };
}

export async function runWave2bFolderWorkspaceCacheEvictionTests() {
  invalidateWorkspaceCaches(null);
  await invalidateEdgeCache();

  const state = {
    ws1Name: 'WS1 Primary',
    ws1TopN: 25,
    ws1Folders: [{ id: 7, workspace_id: 1, name: 'WS1 Camp 7', description: '', color: '#334155', icon: 'folder', metadata: {}, keyword_count: 2, creator_count: 1 }],
    ws2Folders: [{ id: 27, workspace_id: 2, name: 'WS2 Camp 27', description: '', color: '#0f172a', icon: 'folder', metadata: {}, keyword_count: 3, creator_count: 1 }]
  };
  const { sql, counts } = makeDualWorkspaceCacheSql(state);
  const app = makeTestApp({ sql });
  const hWs1 = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
  const hWs2 = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' };

  const warmAll = async () => {
    assert.equal((await app.inject({ method: 'GET', url: '/api/workspaces', headers: hWs1 })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/api/folders', headers: hWs1 })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/api/folders?lite=true', headers: hWs1 })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/api/folders/7', headers: hWs1 })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/api/folders', headers: hWs2 })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/api/folders?lite=true', headers: hWs2 })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/api/folders/27', headers: hWs2 })).statusCode, 200);
    await getCachedWorkspaceSettingsBootstrap(sql, 1, { env: {} });
    await getCachedWorkspaceSettingsBootstrap(sql, 2, { env: {} });
  };

  try {
    // 1. Warm cache hits execute 0 extra SQL queries across all 4 endpoints & settings bootstrap
    await warmAll();
    const totalAfterWarm = counts.total;
    assert.equal((await app.inject({ method: 'GET', url: '/api/workspaces', headers: hWs1 })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/api/folders', headers: hWs1 })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/api/folders?lite=true', headers: hWs1 })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/api/folders/7', headers: hWs1 })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/api/folders', headers: hWs2 })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/api/folders/27', headers: hWs2 })).statusCode, 200);
    await getCachedWorkspaceSettingsBootstrap(sql, 1, { env: {} });
    await getCachedWorkspaceSettingsBootstrap(sql, 2, { env: {} });
    assert.equal(counts.total, totalAfterWarm, 'Warm folder/workspace/settings hits must execute strictly 0 extra SQL queries');

    // 2. createFolder in WS1 evicts WS1 folder caches + workspacesListCache, preserves WS2 folder caches
    const preCreate = { ...counts };
    const createdRes = await app.inject({ method: 'POST', url: '/api/folders', headers: hWs1, payload: { name: 'New WS1 Camp' } });
    assert.ok(createdRes.statusCode === 200 || createdRes.statusCode === 201, `POST /api/folders expected 200/201, got ${createdRes.statusCode}`);
    const wsAfterCreate = counts.workspaces;
    assert.equal((await app.inject({ method: 'GET', url: '/api/workspaces', headers: hWs1 })).statusCode, 200);
    assert.ok(counts.workspaces > wsAfterCreate, 'createFolder must evict workspacesListCache (campaign_count)');
    const ws1FPre = counts.foldersWs1;
    const ws2FPre = counts.foldersWs2;
    assert.equal((await app.inject({ method: 'GET', url: '/api/folders', headers: hWs1 })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/api/folders', headers: hWs2 })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/api/folders/27', headers: hWs2 })).statusCode, 200);
    assert.ok(counts.foldersWs1 > ws1FPre, 'createFolder must evict WS1 foldersListCache');
    assert.equal(counts.foldersWs2, ws2FPre, 'createFolder in WS1 must NOT evict WS2 folder caches');
    assert.ok(preCreate.total >= 0);

    // 3. updateFolder in WS1 evicts WS1 folder list & detail without evicting WS2
    await warmAll();
    const uWs1Pre = counts.foldersWs1;
    const uWs2Pre = counts.foldersWs2;
    assert.equal((await app.inject({ method: 'PATCH', url: '/api/folders/7', headers: hWs1, payload: { name: 'Updated WS1 Camp' } })).statusCode, 200);
    const uWs1Mid = counts.foldersWs1;
    assert.equal((await app.inject({ method: 'GET', url: '/api/folders/7', headers: hWs1 })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/api/folders?lite=true', headers: hWs1 })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/api/folders/27', headers: hWs2 })).statusCode, 200);
    assert.ok(counts.foldersWs1 > uWs1Mid && counts.foldersWs1 > uWs1Pre, 'updateFolder must evict WS1 folder caches');
    assert.equal(counts.foldersWs2, uWs2Pre, 'updateFolder in WS1 must NOT evict WS2 folder caches');

    // 4. Keyword link & unlink in WS1 evicts WS1 folder caches without evicting WS2
    await warmAll();
    const kWs2Pre = counts.foldersWs2;
    assert.equal((await app.inject({ method: 'POST', url: '/api/folders/7/items', headers: hWs1, payload: { keyword_ids: [11] } })).statusCode, 200);
    const kWs1AfterLink = counts.foldersWs1;
    assert.equal((await app.inject({ method: 'GET', url: '/api/folders/7', headers: hWs1 })).statusCode, 200);
    assert.ok(counts.foldersWs1 > kWs1AfterLink, 'Linking keyword must evict WS1 folderDetailCache');
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/folders/7/items/11', headers: hWs1 })).statusCode, 200);
    const kWs1AfterUnlink = counts.foldersWs1;
    assert.equal((await app.inject({ method: 'GET', url: '/api/folders', headers: hWs1 })).statusCode, 200);
    assert.ok(counts.foldersWs1 > kWs1AfterUnlink, 'Unlinking keyword must evict WS1 foldersListCache');
    assert.equal((await app.inject({ method: 'GET', url: '/api/folders', headers: hWs2 })).statusCode, 200);
    assert.equal(counts.foldersWs2, kWs2Pre, 'WS1 keyword link/unlink must NOT evict WS2 folder caches');

    // 5. deleteFolder in WS1 evicts WS1 folders + workspacesListCache without evicting WS2
    await warmAll();
    const dWs2Pre = counts.foldersWs2;
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/folders/88', headers: hWs1 })).statusCode, 200);
    const dWsAfterDel = counts.workspaces;
    const dWs1AfterDel = counts.foldersWs1;
    assert.equal((await app.inject({ method: 'GET', url: '/api/workspaces', headers: hWs1 })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/api/folders', headers: hWs1 })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/api/folders', headers: hWs2 })).statusCode, 200);
    assert.ok(counts.workspaces > dWsAfterDel, 'deleteFolder must evict workspacesListCache');
    assert.ok(counts.foldersWs1 > dWs1AfterDel, 'deleteFolder must evict WS1 foldersListCache');
    assert.equal(counts.foldersWs2, dWs2Pre, 'deleteFolder in WS1 must NOT evict WS2 folder caches');

    // 6. Workspace rename (PATCH /api/workspaces/1) evicts workspacesListCache without evicting WS2 caches
    await warmAll();
    const rWs2FPre = counts.foldersWs2;
    const rWs2SPre = counts.settingsWs2;
    assert.equal((await app.inject({ method: 'PATCH', url: '/api/workspaces/1', headers: hWs1, payload: { name: 'WS1 Renamed' } })).statusCode, 200);
    const rWsAfterPatch = counts.workspaces;
    const wsGet = await app.inject({ method: 'GET', url: '/api/workspaces', headers: hWs1 });
    assert.equal(wsGet.statusCode, 200);
    assert.ok(counts.workspaces > rWsAfterPatch, 'Workspace rename must evict workspacesListCache');
    assert.equal(wsGet.json().workspaces[0].name, 'WS1 Renamed');
    assert.equal((await app.inject({ method: 'GET', url: '/api/folders', headers: hWs2 })).statusCode, 200);
    await getCachedWorkspaceSettingsBootstrap(sql, 2, { env: {} });
    assert.equal(counts.foldersWs2, rWs2FPre, 'Workspace rename must NOT evict WS2 folders cache');
    assert.equal(counts.settingsWs2, rWs2SPre, 'Workspace rename must NOT evict WS2 settings cache');

    // 7. Workspace settings patch in WS1 evicts WS1 settings & folder caches without evicting WS2
    await warmAll();
    const sWs2FPre = counts.foldersWs2;
    const sWs2SPre = counts.settingsWs2;
    assert.equal((await app.inject({ method: 'PATCH', url: '/api/workspaces/settings', headers: hWs1, payload: { default_serp_top_n: 35 } })).statusCode, 200);
    const sWs1SAfter = counts.settingsWs1;
    const sWs1FAfter = counts.foldersWs1;
    await getCachedWorkspaceSettingsBootstrap(sql, 1, { env: {} });
    assert.equal((await app.inject({ method: 'GET', url: '/api/folders', headers: hWs1 })).statusCode, 200);
    assert.ok(counts.settingsWs1 > sWs1SAfter, 'Settings patch must evict WS1 workspaceSettingsBootstrapCache');
    assert.ok(counts.foldersWs1 > sWs1FAfter, 'Settings patch must evict WS1 folder caches');
    await getCachedWorkspaceSettingsBootstrap(sql, 2, { env: {} });
    assert.equal((await app.inject({ method: 'GET', url: '/api/folders', headers: hWs2 })).statusCode, 200);
    assert.equal(counts.settingsWs2, sWs2SPre, 'WS1 settings patch must NOT evict WS2 settings cache');
    assert.equal(counts.foldersWs2, sWs2FPre, 'WS1 settings patch must NOT evict WS2 folder caches');
  } finally {
    invalidateWorkspaceCaches(null);
    await app.close();
  }
}

function extractInlineScriptBlocks(html) {
  const matches = html.match(/<script\b[\s\S]*?<\/script>/gi) || [];
  const blocks = [];
  for (const tag of matches) {
    const open = tag.match(/^<script\b([^>]*)>/i)?.[1] || '';
    if (/\bsrc\s*=/i.test(open)) continue;
    blocks.push(tag.replace(/^<script\b[^>]*>/i, '').replace(/<\/script>$/i, ''));
  }
  return blocks;
}

export async function runWave2bSsrBootstrapHydrationTests() {
  invalidateWorkspaceCaches(null);

  // 1. All 10 SSR page builders + renderSharedDocumentHead are strictly synchronous strings (never Promise)
  const syncOutputs = [
    ['renderSharedDocumentHead', renderSharedDocumentHead({ title: 'Sync Check' })],
    ['getDashboardHtml', getDashboardHtml()],
    ['getKeywordsPageHtml', getKeywordsPageHtml()],
    ['getPinDetailPageHtml', getPinDetailPageHtml('900000001234')],
    ['getCampaignFoldersPageHtml', getCampaignFoldersPageHtml('1', 'crossover')],
    ['getDomainsPageHtml', getDomainsPageHtml()],
    ['getNewbornPageHtml', getNewbornPageHtml()],
    ['getRadarPageHtml', getRadarPageHtml()],
    ['getWatchlistPageHtml', getWatchlistPageHtml()],
    ['getSettingsPageHtml', getSettingsPageHtml()],
    ['getLoginPageHtml', getLoginPageHtml()]
  ];
  for (const [name, out] of syncOutputs) {
    assert.equal(typeof out, 'string', `${name} must return a string synchronously`);
    assert.equal(out instanceof Promise || typeof out?.then === 'function', false, `${name} must NEVER return a Promise`);
  }

  // 2. Warm SSR hits make 0 SQL queries + XSS payload escaping + 0 secret leakage + /login zero bootstrap
  const xssWorkspaceName = 'Evil</script><script>alert(1)</script>\u2028\u2029WS';
  const xssFolderName = 'Camp</script><img src=x onerror=1>\u2028\u2029';
  let warmSqlCount = 0;
  const xssSql = createMockSql((q) => {
    warmSqlCount += 1;
    if (/FROM workspaces w/i.test(q)) {
      return [{ id: 1, name: xssWorkspaceName, slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }];
    }
    if (/FROM workspace_settings\b/i.test(q)) {
      return [{
        workspace_id: 1, default_serp_top_n: 25, min_repin_count: 5, min_save_count: 10, max_pin_age_days: 30,
        extraction_targets: {}, pin_graph_rules: {}, pinterest_cookie_enc: 'ENC_SUPER_SECRET_BLOB',
        rawCookie: 'RAW_COOKIE_LEAK', has_cookie: true, cookie_health: 'valid'
      }];
    }
    if (/FROM keyword_folders\b/i.test(q)) {
      return [{ id: 1, workspace_id: 1, name: xssFolderName, color: '#334155', icon: 'folder', keyword_count: 4, creator_count: 2, effective_serp_top_n: 25, newborn_crawl_enabled: true }];
    }
    return [];
  });
  const xssApp = makeTestApp({ sql: xssSql });
  const auth = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' };
  try {
    const loginHtmlRes = await xssApp.inject({ method: 'GET', url: '/login' });
    assert.equal(loginHtmlRes.statusCode, 200);
    assert.equal(loginHtmlRes.body.includes('__PAE_SSR_BOOTSTRAP__'), false, '/login must never emit SSR bootstrap');

    const ssrWarmUrls = ['/radar', '/settings', '/discover', '/pin/900000001234', '/campaigns/1/keywords'];
    for (const url of ssrWarmUrls) {
      const r1 = await xssApp.inject({ method: 'GET', url, headers: auth });
      assert.equal(r1.statusCode, 200, `Cold SSR ${url} must return 200`);
      assert.ok(r1.body.includes('window.__PAE_SSR_BOOTSTRAP__='), `SSR ${url} must embed __PAE_SSR_BOOTSTRAP__`);
      assert.equal(r1.body.includes('</script><script>alert(1)</script>'), false, `SSR ${url} must escape </script> breakout`);
      assert.equal(r1.body.includes('\u2028') || r1.body.includes('\u2029'), false, `SSR ${url} must escape U+2028/U+2029`);
      assert.equal(r1.body.includes('ENC_SUPER_SECRET_BLOB') || r1.body.includes('RAW_COOKIE_LEAK') || r1.body.includes('"pinterest_cookie_enc"'), false, `SSR ${url} must strip secrets`);

      const inlineBlocks = extractInlineScriptBlocks(r1.body);
      const bootBlock = inlineBlocks.find((b) => b.includes('window.__PAE_SSR_BOOTSTRAP__'));
      assert.ok(bootBlock, `SSR ${url} must include inline bootstrap script block`);
      const sandbox = { window: {} };
      sandbox.globalThis = sandbox.window;
      new vm.Script(bootBlock, { filename: `${url}-bootstrap.js` }).runInNewContext(sandbox);
      assert.equal(sandbox.window.__PAE_SSR_BOOTSTRAP__.slices.workspaces.workspaces[0].name, xssWorkspaceName);
      if (url === '/pin/900000001234') {
        assert.equal(sandbox.window.__PAE_SSR_BOOTSTRAP__.slices.folders.folders[0].name, xssFolderName);
      }
    }

    const sqlAfterCold = warmSqlCount;
    for (const url of ssrWarmUrls) {
      const r2 = await xssApp.inject({ method: 'GET', url, headers: auth });
      assert.equal(r2.statusCode, 200);
    }
    assert.equal(warmSqlCount, sqlAfterCold, 'Warm SSR hits across all studios must make strictly 0 SQL queries');
  } finally {
    await xssApp.close();
  }

  // 3. Graceful degradation on null DB, failing DB, and partial-mock DB (always HTTP 200)
  const failingSql = createMockSql(() => { throw new Error('Simulated PG outage'); });
  const emptySql = createMockSql(() => []);
  for (const [label, opts] of [
    ['null-db', { sql: null, env: { DATABASE_URL: '' } }],
    ['failing-db', { sql: failingSql }],
    ['partial-empty-db', { sql: emptySql }]
  ]) {
    const degradeApp = makeTestApp(opts);
    try {
      for (const url of ['/radar', '/settings', '/discover', '/pin/900000001234', '/campaigns/1/keywords']) {
        const res = await degradeApp.inject({ method: 'GET', url, headers: auth });
        assert.equal(res.statusCode, 200, `[${label}] SSR ${url} must degrade gracefully with HTTP 200`);
      }
    } finally {
      await degradeApp.close();
    }
  }

  // 4. 35-folder stress test: ALL studios stay strictly under locked byte caps
  invalidateWorkspaceCaches(null);
  const folders35 = Array.from({ length: 35 }, (_, i) => ({
    id: i + 1,
    workspace_id: 1,
    name: `Campaign Niche Portfolio Folder Number ${String(i + 1).padStart(2, '0')} Long Title`,
    color: '#334155',
    icon: 'folder',
    keyword_count: 18 + i,
    creator_count: 4 + (i % 5),
    effective_serp_top_n: 25,
    newborn_crawl_enabled: true
  }));
  const stressSql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) {
      return [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 35 }];
    }
    if (/FROM workspace_settings\b/i.test(q)) {
      return [{ workspace_id: 1, default_serp_top_n: 25, min_repin_count: 5, min_save_count: 10, max_pin_age_days: 30, extraction_targets: {}, pin_graph_rules: {}, has_cookie: false }];
    }
    if (/FROM keyword_folders\b/i.test(q)) return folders35;
    return [];
  });
  const stressApp = makeTestApp({ sql: stressSql });
  try {
    const budgetChecks = [
      ['/pin/900000001234', 175 * 1024],
      ['/campaigns/1/keywords', 245 * 1024],
      ['/keywords', 245 * 1024],
      ['/campaigns/1/discover', 225 * 1024],
      ['/discover', 225 * 1024],
      ['/campaigns/1', 215 * 1024],
      ['/domains', 240 * 1024],
      ['/radar', 120 * 1024],
      ['/settings', 120 * 1024],
      ['/watchlist', 120 * 1024],
      ['/creators', 300 * 1024]
    ];
    for (const [url, maxBytes] of budgetChecks) {
      const res = await stressApp.inject({ method: 'GET', url, headers: auth });
      assert.equal(res.statusCode, 200);
      const byteLen = Buffer.byteLength(res.body, 'utf8');
      assert.ok(byteLen < maxBytes, `35-folder stress ${url} (${byteLen} B) must stay < ${maxBytes} B`);
      if (url === '/pin/900000001234' || url === '/campaigns/1/keywords') {
        const bootBlock = extractInlineScriptBlocks(res.body).find((b) => b.includes('window.__PAE_SSR_BOOTSTRAP__'));
        const sb = { window: {} };
        new vm.Script(bootBlock).runInNewContext(sb);
        assert.ok(sb.window.__PAE_SSR_BOOTSTRAP__.slices.workspaces, `${url} must keep workspaces slice under 35f cap`);
        assert.equal(sb.window.__PAE_SSR_BOOTSTRAP__.slices.folders, undefined, `${url} must omit overflowing 35-folder slice to honor 3.5 KiB inline cap`);
      }
    }
  } finally {
    invalidateWorkspaceCaches(null);
    await stressApp.close();
  }
}
