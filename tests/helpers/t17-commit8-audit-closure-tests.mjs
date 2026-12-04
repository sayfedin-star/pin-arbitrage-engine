/**
 * tests/helpers/t17-commit8-audit-closure-tests.mjs
 *
 * Behavioral regression tests for Commit #8 remaining P1, P2, and P3 audit findings:
 *   - P1-1: `POST /api/cache/invalidate` multi-workspace invalidation for fleet scopes
 *   - P1-3 / P3-5: `redactSecrets` coverage for `SHIELD_PIN`, `SESSION_HMAC_SECRET`, `API_SECRET_KEY_PREV`
 *   - P2-1: `cookie_last_error` strictly <= 128 chars matching `VARCHAR(128)`
 *   - P2-2: `ww.is_paused = FALSE` (no `COALESCE` wrapper) across all due-sweep queries
 *   - P2-3: `?search=` URL query hydration in `keywordsApp` and `newbornApp`
 *   - P2-4: Folder-scoped creator fleet sweep (`FOLDER_ID`) + Phase 2 tracked-pins scoping
 *   - P3-3: `folders-client-pins.mjs` `notes` + `POST /api/watchlist` `notes`/`display_label` alignment
 *   - P3-6: `getLoginPageHtml()` clean V5 head without unused `tailwindScriptHtml`
 *
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';

import {
  redactSecrets,
  getCachedOrFetch
} from '../../src/http/security-and-response.mjs';
import {
  crossoverCache,
  pulseMemoryCache
} from '../../src/lib/cache-registry.mjs';
import {
  encryptSecret,
  buildWorkspaceCookieAad
} from '../../src/lib/secret-crypto.mjs';
import {
  queryActiveCreatorsForDispatch,
  queryDispatchTelemetryCounts
} from '../../scripts/lib/creator-fleet-helpers.mjs';
import {
  loadWatchlistCreatorContext,
  stampWatchlistCreatorSweep
} from '../../scripts/lib/creator-velocity-context.mjs';
import { fetchTrackedCreatorPinsForWorker } from '../../scripts/lib/creator-velocity-phase2.mjs';
import { runCreatorFleetDispatch } from '../../scripts/creator-fleet.mjs';
import { getLoginPageHtml } from '../../src/ui/login/index.mjs';
import { PAE_SHELL_TEXT } from '../../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../../src/ui/client-assets.mjs';
import {
  TEST_API_KEY,
  TEST_ENCRYPTION_KEY_HEX,
  createMockSql,
  makeTestApp
} from './mock-harness.mjs';
import { instantiateStudioWithShell } from './ui-shell-alpine-audit.mjs';

export async function runCommit8AuditClosureTests() {
  // 1. P1-1: POST /api/cache/invalidate fleet scopes invalidate ALL workspaces (1..N)
  const cacheApp = makeTestApp({
    sql: createMockSql((q) => {
      if (q.includes('FROM workspaces')) {
        return [
          { id: 1, name: 'WS1', slug: 'default', is_default: true },
          { id: 2, name: 'WS2', slug: 'ws2', is_default: false }
        ];
      }
      return [];
    })
  });
  try {
    let edgeFetchCountWs2 = 0;
    const seedCaches = async () => {
      crossoverCache.set('ws:1:folder:10', { v: 1 });
      crossoverCache.set('ws:2:folder:20', { v: 2 });
      pulseMemoryCache.set('ws:1:pulse:all:24h', { v: 1 });
      pulseMemoryCache.set('ws:2:pulse:all:24h', { v: 2 });
      await getCachedOrFetch('ws:1:domains:top', async () => ({ v: 1 }), 60000, 60000);
      await getCachedOrFetch('ws:2:domains:top', async () => {
        edgeFetchCountWs2 += 1;
        return { v: edgeFetchCountWs2 };
      }, 60000, 60000);
    };

    for (const payload of [
      { scope: 'all_folders', event: 'crawl_complete' },
      { scope: 'newborn', event: 'newborn_hunt_complete' },
      { event: 'fleet_refresh' }
    ]) {
      await seedCaches();
      const beforeWs2Fetches = edgeFetchCountWs2;
      const res = await cacheApp.inject({
        method: 'POST',
        url: '/api/cache/invalidate',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().invalidated_all_workspaces, true);
      assert.equal(crossoverCache.get('ws:1:folder:10'), undefined);
      assert.equal(crossoverCache.get('ws:2:folder:20'), undefined, `Payload ${JSON.stringify(payload)} must evict WS2 crossoverCache`);
      assert.equal(pulseMemoryCache.get('ws:2:pulse:all:24h'), undefined, `Payload ${JSON.stringify(payload)} must evict WS2 pulseMemoryCache`);
      await getCachedOrFetch('ws:2:domains:top', async () => {
        edgeFetchCountWs2 += 1;
        return { v: edgeFetchCountWs2 };
      }, 60000, 60000);
      assert.equal(edgeFetchCountWs2, beforeWs2Fetches + 1, `Payload ${JSON.stringify(payload)} must evict WS2 edgeCache`);
    }

    // Explicit x-workspace-id + scope: 'workspace' still stays strictly WS1-scoped
    await seedCaches();
    const beforeScopedWs2Fetches = edgeFetchCountWs2;
    const scopedRes = await cacheApp.inject({
      method: 'POST',
      url: '/api/cache/invalidate',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
      payload: { scope: 'workspace' }
    });
    assert.equal(scopedRes.statusCode, 200);
    assert.equal(scopedRes.json().invalidated_all_workspaces, false);
    assert.equal(crossoverCache.get('ws:1:folder:10'), undefined);
    assert.deepEqual(crossoverCache.get('ws:2:folder:20'), { v: 2 });
    await getCachedOrFetch('ws:2:domains:top', async () => {
      edgeFetchCountWs2 += 1;
      return { v: edgeFetchCountWs2 };
    }, 60000, 60000);
    assert.equal(edgeFetchCountWs2, beforeScopedWs2Fetches, 'WS1-scoped invalidation must preserve WS2 edgeCache');
  } finally {
    await cacheApp.close();
  }

  // 2. P1-3 & P3-5: redactSecrets scrubs SHIELD_PIN, SESSION_HMAC_SECRET, API_SECRET_KEY_PREV, COOKIE_ENCRYPTION_KEY_PREV
  const rawSensitive = [
    'SHIELD_PIN=987654',
    'session_hmac_secret=super-hmac-secret-value',
    'API_SECRET_KEY_PREV=prev-api-key-999',
    'COOKIE_ENCRYPTION_KEY_PREV=abcdef0123456789',
    'https://app.example/cb?shield_pin=112233&session_hmac_secret=xyz987&api_secret_key_prev=oldkey'
  ].join(' ');
  const scrubbed = redactSecrets(rawSensitive);
  for (const leaked of ['987654', 'super-hmac-secret-value', 'prev-api-key-999', 'abcdef0123456789', '112233', 'xyz987', 'oldkey']) {
    assert.equal(scrubbed.includes(leaked), false, `redactSecrets must scrub "${leaked}"`);
  }

  // 3. P2-1: cookie_last_error strictly <= 128 chars in SQL write & HTTP response
  const encCookie = encryptSecret('_pinterest_sess=probeToken123; _auth=1', {
    aad: buildWorkspaceCookieAad(1),
    env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }
  });
  let capturedCookieErr = null;
  const probeSql = createMockSql((q, vals) => {
    if (q.includes('FROM workspace_settings') && q.includes('pinterest_cookie_enc')) {
      return [{ pinterest_cookie_enc: encCookie }];
    }
    if (q.includes('UPDATE workspace_settings') && q.includes('cookie_last_error')) {
      capturedCookieErr = vals[1];
      return [{ cookie_checked_at: '2026-12-04T00:00:00Z' }];
    }
    return [];
  });
  const longProbeErr = 'PROBE_FAILED_' + 'X'.repeat(280);
  const probeApp = makeTestApp({
    sql: probeSql,
    env: {
      PINTEREST_COOKIE_PROBE_FN: async () => ({ valid: false, status: 500, error: longProbeErr })
    }
  });
  try {
    const probeRes = await probeApp.inject({
      method: 'POST',
      url: '/api/workspaces/cookie/test',
      headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
      payload: {}
    });
    assert.equal(probeRes.statusCode, 200);
    const body = probeRes.json();
    assert.equal(body.cookie_health, 'expired');
    assert.equal(typeof body.cookie_last_error, 'string');
    assert.equal(body.cookie_last_error.length, 128, 'HTTP cookie_last_error must truncate to VARCHAR(128)');
    assert.equal(String(capturedCookieErr || '').length, 128, 'SQL cookie_last_error must truncate to VARCHAR(128)');
  } finally {
    await probeApp.close();
  }

  // 4. P2-2: All 6 due-sweep queries use ww.is_paused = FALSE (partial index idx_ww_creator_sweep_due eligible)
  const idxSql = createMockSql(() => []);
  await queryActiveCreatorsForDispatch(idxSql, { workspaceId: 1 });
  await queryActiveCreatorsForDispatch(idxSql, { workspaceId: null });
  await queryDispatchTelemetryCounts(idxSql, { workspaceId: 1 });
  await loadWatchlistCreatorContext(idxSql, { workspaceId: 1 });
  await stampWatchlistCreatorSweep(idxSql, { username: 'chef_monroe', workspaceId: 1 });

  const dueSweepQueries = idxSql.calls.filter((c) => c.sql.includes("ww.sweep_mode = 'full_sweep'"));
  assert.ok(dueSweepQueries.length >= 5, `Expected >= 5 due-sweep SQL queries, got ${dueSweepQueries.length}`);
  for (const call of dueSweepQueries) {
    assert.equal(call.sql.includes('COALESCE(ww.is_paused, FALSE) = FALSE'), false, `Query must not wrap ww.is_paused in COALESCE: ${call.sql}`);
    assert.ok(call.sql.includes('ww.is_paused = FALSE'), `Query must match partial index predicate ww.is_paused = FALSE: ${call.sql}`);
  }

  // 5. P2-3: ?search= URL query hydration in keywordsApp and newbornApp
  const cmdCode = getClientJsAsset('command-palette').code;
  const kwRig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode,
    studioCode: getClientJsAsset('keywords').code,
    factoryExpr: 'keywordStudio()',
    pathname: '/keywords',
    search: '?search=high+protein+dinner',
    fetchImpl: async () => new Response(JSON.stringify({ success: true, keywords: [], folders: [], settings: {} }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  });
  kwRig.appInstance.init();
  assert.equal(kwRig.appInstance.dashboardSearch, 'high protein dinner', 'keywordsApp.init() must hydrate dashboardSearch from ?search=');

  const nbRequests = [];
  const nbRig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode,
    studioCode: getClientJsAsset('newborn').code,
    factoryExpr: "newbornStudioApp('', '')",
    pathname: '/discover',
    search: '?search=autumn+recipes',
    fetchImpl: async (url) => {
      nbRequests.push(String(url));
      return new Response(JSON.stringify({ success: true, candidates: [], runs: [], folders: [], settings: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });
  await nbRig.appInstance.init();
  assert.equal(nbRig.appInstance.filters.search, 'autumn recipes', 'newbornApp.init() must hydrate filters.search from ?search=');
  assert.equal(nbRig.appInstance.huntInput, 'autumn recipes', 'newbornApp.init() must populate huntInput from ?search=');
  assert.equal(nbRig.appInstance.activeView, 'results', 'newbornApp.init() must switch to results tab on /discover?search=');
  assert.ok(
    nbRequests.some((u) => u.includes('/api/newborn/candidates') && u.includes('search=autumn+recipes')),
    'newbornApp.init() must immediately query /api/newborn/candidates with search param'
  );

  // 6. P2-4: Folder-scoped creator fleet sweep (FOLDER_ID) restricts creators & Phase 2 tracked pins to folder_id
  const folderFleetSql = createMockSql((q) => {
    if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
      return [{ id: 7, name: 'Protein Campaign', metadata: {} }];
    }
    if (q.includes('FROM competitor_profiles cp')) {
      return [{ id: 42, username: 'folder7_creator', sweep_mode: 'metrics_only', last_synced_at: null }];
    }
    if (q.includes('active_tracked_pins')) {
      return [{ active_tracked_pins: 1 }];
    }
    if (q.includes('active_watchlist_creators')) {
      return [{ active_watchlist_creators: 1, paused_watchlist_creators: 0, full_sweep_due_creators: 0 }];
    }
    return [];
  });
  const folderDispatch = await runCreatorFleetDispatch({
    sql: folderFleetSql,
    env: { TARGET_ACCOUNT: 'all', WORKSPACE_ID: '1', FOLDER_ID: '7' },
    pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 })
  });
  assert.ok(folderDispatch.taskCount >= 1);
  assert.ok(folderDispatch.matrixTasks.every((t) => t.folder_id === '7'), 'Folder-scoped creator fleet matrixTasks must carry folder_id="7"');
  const dispatchCreatorsQuery = folderFleetSql.calls.find((c) => c.sql.includes('FROM competitor_profiles cp'));
  assert.ok(dispatchCreatorsQuery && dispatchCreatorsQuery.sql.includes('fci.folder_id ='), 'Folder-scoped dispatch must filter by fci.folder_id');
  assert.equal(dispatchCreatorsQuery.sql.includes('OR EXISTS ('), false, 'Folder-scoped dispatch must NOT sweep unrelated workspace_watchlist creators');
  assert.ok(dispatchCreatorsQuery.values.includes(7), 'Folder-scoped dispatch must bind folderId=7');

  const phase2FolderSql = createMockSql(() => []);
  await fetchTrackedCreatorPinsForWorker(phase2FolderSql, { workerIndex: 0, workerTotal: 20, workspaceId: 1, folderId: 7 });
  const phase2FolderQuery = phase2FolderSql.calls.find((c) => c.sql.includes('FROM public.workspace_creator_tracked_pins wctp'));
  assert.ok(phase2FolderQuery && phase2FolderQuery.sql.includes('public.folder_competitor_items fci'), 'Phase 2 with folderId must scope to folder_competitor_items');
  assert.ok(phase2FolderQuery.values.includes(7), 'Phase 2 with folderId must bind folderId=7');

  // 7. P3-3: folders-client-pins.mjs sends notes + POST /api/watchlist accepts notes and legacy display_label
  const wlBodies = [];
  const foldersRig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode,
    studioCode: getClientJsAsset('folders').code,
    factoryExpr: "foldersApp('7')",
    pathname: '/campaigns/7',
    fetchImpl: async (url, opts = {}) => {
      if (String(url) === '/api/watchlist' && opts.body) {
        wlBodies.push(JSON.parse(opts.body));
      }
      return new Response(JSON.stringify({ success: true, item: { id: 1 } }), {
        status: 201,
        headers: { 'content-type': 'application/json' }
      });
    }
  });
  foldersRig.appInstance.activeFolderId = 7;
  await foldersRig.appInstance.sendCreatorToWatchlist('@chef_monroe', 'Chef Monroe');
  assert.equal(wlBodies.length, 1);
  assert.equal(wlBodies[0].notes, 'Chef Monroe', 'folders-client-pins sendCreatorToWatchlist must send notes');
  assert.equal(wlBodies[0].display_label, undefined, 'folders-client-pins sendCreatorToWatchlist must not send legacy display_label');
  assert.equal(wlBodies[0].added_from_folder_id, 7);

  const persistedNotes = [];
  const wlApp = makeTestApp({
    sql: createMockSql((q, vals) => {
      if (q.includes('INSERT INTO workspace_watchlist')) {
        persistedNotes.push(vals[5]);
        return [{ id: persistedNotes.length, workspace_id: 1, entity_type: vals[1], entity_key: vals[2], sweep_mode: vals[3], is_paused: false, notes: vals[5] }];
      }
      return [];
    })
  });
  try {
    const rNotes = await wlApp.inject({
      method: 'POST',
      url: '/api/watchlist',
      headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
      payload: { entity_type: 'creator', entity_key: 'chef_one', notes: 'Canonical Note' }
    });
    assert.equal(rNotes.statusCode, 201);
    const rLegacy = await wlApp.inject({
      method: 'POST',
      url: '/api/watchlist',
      headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
      payload: { entity_type: 'creator', entity_key: 'chef_two', display_label: 'Legacy Label Fallback' }
    });
    assert.equal(rLegacy.statusCode, 201);
    assert.deepEqual(persistedNotes, ['Canonical Note', 'Legacy Label Fallback']);
  } finally {
    await wlApp.close();
  }

  // 8. P3-6: getLoginPageHtml() emits clean V5 head with vendored tailwind.css and zero inline tailwind.config
  const loginHtml = getLoginPageHtml({ nextPath: '/radar' });
  assert.ok(loginHtml.includes('/vendor/tailwind.css'));
  assert.equal(loginHtml.includes('tailwind.config'), false);
}
