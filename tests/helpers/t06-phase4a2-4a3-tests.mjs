/**
 * tests/helpers/t06-phase4a2-4a3-tests.mjs
 *
 * Extracted behavioral tests for Suite 06 Part 4:
 * Phase 4A.2 zero-egress fleet default & auto-run dispatch,
 * and Phase 4A.3 upfront 409 CAMPAIGN_NEWBORN_CRAWL_DISABLED, cluster folder inheritance & mode validation.
 */

import assert from 'node:assert/strict';

import { runNewbornFleetDispatch } from '../../scripts/lib/newborn-fleet-dispatch.mjs';
import {
  enqueueNewbornRun,
  createFleetBackedNewbornRun
} from '../../src/modules/newborn/run-queue.mjs';
import {
  resolveExecutionMode,
  assertNewbornFolderEnabled
} from '../../src/routes/newborn-helpers.mjs';
import { assertClusterInWorkspace } from '../../src/modules/newborn/run-queue-state.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp,
  withMockedGlobalFetch
} from './mock-harness.mjs';

export async function runNewbornPhase4A2FleetDefaultTests() {
  // 1. resolveExecutionMode defaults to 'fleet' and NEVER downgrades 'auto' or default to 'direct' when token missing
  const noTokDefault = resolveExecutionMode({});
  assert.equal(noTokDefault.mode, 'fleet');
  assert.equal(noTokDefault.status, 503);
  assert.equal(noTokDefault.error, 'GITHUB_TOKEN_MISSING');

  const noTokAuto = resolveExecutionMode({ requestedMode: 'auto', keywordsCount: 1, estimatedPins: 100, env: {} });
  assert.equal(noTokAuto.mode, 'fleet');
  assert.equal(noTokAuto.status, 503);
  assert.equal(noTokAuto.error, 'GITHUB_TOKEN_MISSING');

  const explicitDirect = resolveExecutionMode({ requestedMode: 'direct', env: {} });
  assert.equal(explicitDirect.mode, 'direct');
  assert.equal(explicitDirect.error, undefined);

  const patAuto = resolveExecutionMode({ requestedMode: 'auto', env: { GITHUB_PAT: 'pat_tok' } });
  assert.equal(patAuto.mode, 'fleet');
  assert.equal(patAuto.hasGitHubToken, true);

  // 2. assertClusterInWorkspace selects folder_id
  const clusterStateSql = createMockSql(() => [{ id: 77, workspace_id: 2, folder_id: 55 }]);
  const clusterMeta = await assertClusterInWorkspace(clusterStateSql, 77, 2);
  assert.equal(clusterMeta.folder_id, 55);
  assert.ok(/SELECT\s+id,\s*workspace_id,\s*folder_id\s+FROM\s+newborn_keyword_clusters/i.test(clusterStateSql.calls[0].sql));

  // 3. HTTP routes: POST /api/newborn/discover & POST /api/newborn/auto-run fail closed 503 without GITHUB_TOKEN (0 fetches)
  const routeSql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) {
      return [
        { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
        { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
      ];
    }
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, execution_mode: 'fleet', newborn_settings: {}, pin_graph_rules: {} }];
    if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 888, workspace_id: 2, status: 'queued', execution_mode: 'fleet' }];
    if (/FROM newborn_keyword_clusters/i.test(q)) {
      return [{ id: 77, workspace_id: 2, folder_id: 55, seed_keyword: 'boho lamp', keywords: [] }];
    }
    if (/FROM keyword_folders/i.test(q)) {
      return [{
        id: 55, name: 'Newborn Disabled Folder', workspace_id: 2,
        serp_top_n: 20, serp_crawl_enabled: true, newborn_crawl_enabled: false, velocity_tracking_enabled: true,
        pin_graph_rules: {}, metadata: {}
      }];
    }
    return [];
  });

  const appNoToken = makeTestApp({ sql: routeSql, env: {} });
  let outboundWithoutToken = 0;
  try {
    await withMockedGlobalFetch(
      async () => {
        outboundWithoutToken += 1;
        return new Response('{}', { status: 200 });
      },
      async () => {
        const disc503 = await appNoToken.inject({
          method: 'POST',
          url: '/api/newborn/discover',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
          payload: JSON.stringify({ seed_queries: ['boho lamp'] })
        });
        assert.equal(disc503.statusCode, 503);
        assert.equal(disc503.json().error, 'GITHUB_TOKEN_MISSING');

        const auto404 = await appNoToken.inject({
          method: 'POST',
          url: '/api/newborn/auto-run',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
          payload: JSON.stringify({ seed_queries: ['boho lamp'] })
        });
        assert.equal(auto404.statusCode, 404, 'Retired POST /api/newborn/auto-run must return 404');
      }
    );
    assert.equal(outboundWithoutToken, 0, 'Must perform 0 outbound HTTP calls when GITHUB_TOKEN is missing');
  } finally {
    await appNoToken.close();
  }

  // 4. With GITHUB_TOKEN: POST /api/newborn/discover dispatches newborn-hunter.yml (202, fleet, 0 Pinterest calls),
  //    AND POST /api/newborn/cluster/hunt with cluster_id=77 (omitting folder_id) inherits cluster.folder_id=55 and returns 409!
  const appWithToken = makeTestApp({
    sql: routeSql,
    env: { GITHUB_TOKEN: 'ghp_test_tok', GITHUB_REPOSITORY: 'owner/repo' }
  });
  const dispatchedUrls = [];
  try {
    await withMockedGlobalFetch(
      async (url) => {
        dispatchedUrls.push(String(url));
        return new Response(null, { status: 204 });
      },
      async () => {
        const disc202 = await appWithToken.inject({
          method: 'POST',
          url: '/api/newborn/discover',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
          payload: JSON.stringify({ seed_queries: ['boho lamp'] })
        });
        assert.equal(disc202.statusCode, 202);
        const discJson = disc202.json();
        assert.equal(discJson.execution_mode, 'fleet');
        assert.equal(discJson.workflow, 'newborn-hunter.yml');
        assert.equal(dispatchedUrls.length, 1);
        assert.ok(dispatchedUrls[0].includes('newborn-hunter.yml'));

        const clusterHunt409 = await appWithToken.inject({
          method: 'POST',
          url: '/api/newborn/cluster/hunt',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
          payload: JSON.stringify({ cluster_id: 77, keywords: ['boho lamp'] })
        });
        assert.equal(clusterHunt409.statusCode, 409, `Expected 409 for cluster tied to disabled folder, got ${clusterHunt409.statusCode}: ${clusterHunt409.body}`);
        assert.equal(clusterHunt409.json().error, 'CAMPAIGN_NEWBORN_CRAWL_DISABLED');
        assert.equal(dispatchedUrls.length, 1, 'Blocked cluster/hunt must NOT dispatch GHA or Pinterest HTTP requests');
      }
    );
  } finally {
    await appWithToken.close();
  }
}

export async function runNewbornPhase4A3FolderGateTests() {
  const disabledClusterSql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) {
      return [
        { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
        { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
      ];
    }
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, execution_mode: 'fleet', newborn_settings: {}, pin_graph_rules: {} }];
    if (/FROM newborn_runs/i.test(q)) return [{ id: 901, workspace_id: 2, folder_id: 55, cluster_id: 77, status: 'queued', run_type: 'discovery', selected_keywords: ['boho lamp'], seed_queries: ['boho lamp'], config_snapshot: {}, shards_total: 1 }];
    if (/FROM newborn_keyword_clusters/i.test(q)) {
      return [{ id: 77, workspace_id: 2, folder_id: 55, seed_keyword: 'boho lamp', keywords: [{ keyword: 'boho lamp' }] }];
    }
    if (/is_active_newborn/i.test(q)) return [{ id: 55, is_active_newborn: false }];
    if (/FROM keyword_folders/i.test(q)) {
      return [{
        id: 55, name: 'Disabled Newborn', workspace_id: 2,
        serp_top_n: 20, serp_crawl_enabled: true, newborn_crawl_enabled: false, velocity_tracking_enabled: true,
        pin_graph_rules: {}, metadata: {}
      }];
    }
    return [];
  });

  // 1. assertNewbornFolderEnabled throws 409 directly
  await assert.rejects(
    () => assertNewbornFolderEnabled(disabledClusterSql, 55, 2),
    (err) => err?.status === 409 && err?.code === 'CAMPAIGN_NEWBORN_CRAWL_DISABLED'
  );

  // 2. Even WITHOUT GITHUB_TOKEN and WITHOUT body.keywords, routes return 409 upfront (BEFORE 400/503), and invalid mode on /fleet-dispatch returns 400
  const noTokApp = makeTestApp({ sql: disabledClusterSql, env: {} });
  let outboundDials = 0;
  try {
    await withMockedGlobalFetch(
      async () => {
        outboundDials += 1;
        return new Response(null, { status: 204 });
      },
      async () => {
        const bareCluster409 = await noTokApp.inject({
          method: 'POST', url: '/api/newborn/cluster/hunt',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
          payload: JSON.stringify({ cluster_id: 77 })
        });
        assert.equal(bareCluster409.statusCode, 409);
        assert.equal(bareCluster409.json().error, 'CAMPAIGN_NEWBORN_CRAWL_DISABLED');

        const disc409 = await noTokApp.inject({
          method: 'POST', url: '/api/newborn/discover',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
          payload: JSON.stringify({ folder_id: 55, seed_queries: ['boho lamp'] })
        });
        assert.equal(disc409.statusCode, 409);

        const snow404 = await noTokApp.inject({
          method: 'POST', url: '/api/newborn/snowball',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
          payload: JSON.stringify({ folder_id: 55, seed_pin_ids: ['123456789012'] })
        });
        assert.equal(snow404.statusCode, 404, 'Retired POST /api/newborn/snowball must return 404');

        const auto404 = await noTokApp.inject({
          method: 'POST', url: '/api/newborn/auto-run',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
          payload: JSON.stringify({ folder_id: 55 })
        });
        assert.equal(auto404.statusCode, 404, 'Retired POST /api/newborn/auto-run must return 404');

        const fdFolder409 = await noTokApp.inject({
          method: 'POST', url: '/api/newborn/fleet-dispatch',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
          payload: JSON.stringify({ folder_id: 55, mode: 'discovery' })
        });
        assert.equal(fdFolder409.statusCode, 409);

        const fdRun409 = await noTokApp.inject({
          method: 'POST', url: '/api/newborn/fleet-dispatch',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
          payload: JSON.stringify({ run_id: 901, mode: 'db_run' })
        });
        assert.equal(fdRun409.statusCode, 409);

        const fdCluster409 = await noTokApp.inject({
          method: 'POST', url: '/api/newborn/fleet-dispatch',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
          payload: JSON.stringify({ cluster_id: 77, mode: 'discovery' })
        });
        assert.equal(fdCluster409.statusCode, 409);

        const fdBadMode400 = await noTokApp.inject({
          method: 'POST', url: '/api/newborn/fleet-dispatch',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
          payload: JSON.stringify({ mode: 'bogus_mode' })
        });
        assert.equal(fdBadMode400.statusCode, 400);
        assert.equal(fdBadMode400.json().error, 'BAD_REQUEST');
      }
    );
    assert.equal(outboundDials, 0, 'Blocked / invalid Newborn routes must make 0 outbound HTTP calls');
  } finally {
    await noTokApp.close();
  }

  // 3. Bare cluster/hunt { cluster_id } on enabled folder falls back to clusterRow.keywords and dispatches fleet 202
  const enabledClusterSql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) {
      return [
        { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
        { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
      ];
    }
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, execution_mode: 'fleet', newborn_settings: {}, pin_graph_rules: {} }];
    if (/FROM newborn_keyword_clusters/i.test(q)) {
      return [{ id: 78, workspace_id: 2, folder_id: 56, seed_keyword: 'boho lamp', keywords: [{ keyword: 'boho lamp' }, { keyword: 'rattan lamp' }] }];
    }
    if (/FROM keyword_folders/i.test(q)) {
      return [{ id: 56, name: 'Enabled Newborn', workspace_id: 2, serp_top_n: 20, serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: {} }];
    }
    if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 902, workspace_id: 2, folder_id: 56, status: 'queued', execution_mode: 'fleet' }];
    return [];
  });
  const enabledApp = makeTestApp({ sql: enabledClusterSql, env: { GITHUB_PAT: 'pat_tok', GITHUB_REPOSITORY: 'owner/repo' } });
  try {
    const okBareCluster = await withMockedGlobalFetch(
      async () => new Response(null, { status: 204 }),
      () => enabledApp.inject({
        method: 'POST', url: '/api/newborn/cluster/hunt',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
        payload: JSON.stringify({ cluster_id: 78 })
      })
    );
    assert.equal(okBareCluster.statusCode, 202);
    assert.equal(okBareCluster.json().selected_keywords_count, 2);
  } finally {
    await enabledApp.close();
  }

  // 4. enqueueNewbornRun & createFleetBackedNewbornRun derive effectiveFolderId from clusterRow.folder_id (409 when disabled, stored on newborn_runs when enabled)
  await assert.rejects(
    () => enqueueNewbornRun(disabledClusterSql, { workspaceId: 2, clusterId: 77, seedQueries: ['boho lamp'] }),
    (err) => err?.status === 409 && err?.code === 'CAMPAIGN_NEWBORN_CRAWL_DISABLED'
  );
  await assert.rejects(
    () => createFleetBackedNewbornRun(disabledClusterSql, { workspaceId: 2, clusterId: 77, seedQueries: ['boho lamp'], env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } }),
    (err) => err?.status === 409 && err?.code === 'CAMPAIGN_NEWBORN_CRAWL_DISABLED'
  );
  const fleetCreated = await withMockedGlobalFetch(
    async () => new Response(null, { status: 204 }),
    () => createFleetBackedNewbornRun(enabledClusterSql, { workspaceId: 2, clusterId: 78, seedQueries: ['boho lamp'], env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } })
  );
  assert.equal(fleetCreated.ok, true);
  const insertRunCall = enabledClusterSql.calls.find((c) => /INSERT INTO newborn_runs/i.test(c.sql));
  assert.ok(insertRunCall && insertRunCall.values.includes(56), 'createFleetBackedNewbornRun must persist clusterRow.folder_id in newborn_runs.folder_id');

  // 5. Stage 0 runNewbornFleetDispatch blocks resolvedClusterId tied to disabled folder (both db_run and non-db_run)
  const stage0BlockedDisc = await runNewbornFleetDispatch({
    sql: disabledClusterSql,
    parsedArgs: { targetMode: 'discovery', clusterId: 77, seedQueries: ['boho lamp'], force: true, workspaceId: 2 },
    env: {}
  });
  assert.equal(stage0BlockedDisc.skipReason, 'folder_paused_or_blocked');
  assert.equal(stage0BlockedDisc.taskCount, 0);

  const dbRunNoFolderSql = createMockSql((q) => {
    if (/FROM newborn_runs/i.test(q)) return [{ id: 905, workspace_id: 2, folder_id: null, cluster_id: 77, status: 'queued', run_type: 'discovery', selected_keywords: ['boho lamp'], config_snapshot: {}, shards_total: 1 }];
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, newborn_settings: {}, pin_graph_rules: {} }];
    if (/COUNT\(\*\)::int AS total/i.test(q)) return [{ total: 0 }];
    if (/FROM newborn_keyword_clusters/i.test(q)) return [{ folder_id: 55 }];
    if (/is_active_newborn/i.test(q)) return [{ id: 55, is_active_newborn: false }];
    return [];
  });
  const stage0BlockedDbRun = await runNewbornFleetDispatch({
    sql: dbRunNoFolderSql,
    parsedArgs: { targetMode: 'db_run', runId: 905, force: true, workspaceId: 2 },
    env: {}
  });
  assert.equal(stage0BlockedDbRun.skipReason, 'folder_paused_or_blocked');
  assert.equal(stage0BlockedDbRun.taskCount, 0);
  const cancelUpdate = dbRunNoFolderSql.calls.find(
    (c) => /UPDATE newborn_runs/i.test(c.sql) && /status\s*=\s*'cancelled'/i.test(c.sql)
  );
  assert.ok(cancelUpdate, 'Stage 0 db_run skip on paused/blocked folder must cancel the queued newborn_runs row');
  assert.ok(cancelUpdate.values.includes(905), 'Cancel UPDATE must target resolvedRunId 905');
}
