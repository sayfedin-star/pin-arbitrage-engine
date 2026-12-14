/**
 * tests/helpers/t06-phase4a2-4a3-tests.mjs
 *
 * Extracted behavioral tests for Suite 06 Part 4:
 * Phase 4A.2 zero-egress fleet default & auto-run dispatch,
 * Phase 4A.3 upfront 409 CAMPAIGN_NEWBORN_CRAWL_DISABLED, cluster folder inheritance & mode validation,
 * and metadata-paused Newborn folder 409 FOLDER_CRAWLING_PAUSED enforcement.
 */

import assert from 'node:assert/strict';

import { runNewbornFleetDispatch } from '../../scripts/lib/newborn-fleet-dispatch.mjs';
import {
  ACTIVE_NEWBORN_CAMPAIGN_FILTER_SQL,
  isCampaignFolderMetadataPaused,
  isNewbornFolderPaused
} from '../../src/lib/sql-guards.mjs';
import {
  enqueueNewbornRun,
  createFleetBackedNewbornRun
} from '../../src/modules/newborn/run-queue.mjs';
import {
  resolveExecutionMode,
  assertNewbornFolderEnabled
} from '../../src/routes/newborn-helpers.mjs';
import { assertClusterInWorkspace } from '../../src/modules/newborn/run-queue-state.mjs';
import { createMockSql, withMockedGlobalFetch } from './mock-harness.mjs';
import { TWO_WS, GH_ENV, wsHeaders, withApp } from './t06-settings-and-queue-tests.mjs';

const makeFolder = (id, name, { newborn = false, metadata = {} } = {}) => ({
  id, name, workspace_id: 2, serp_top_n: 20, serp_crawl_enabled: true,
  newborn_crawl_enabled: newborn, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata
});

export async function runNewbornPhase4A2FleetDefaultTests() {
  // 1. resolveExecutionMode defaults to 'fleet' and NEVER downgrades 'auto' or default to 'direct' when token missing
  const noTokDefault = resolveExecutionMode({});
  assert.deepEqual([noTokDefault.mode, noTokDefault.status, noTokDefault.error], ['fleet', 503, 'GITHUB_TOKEN_MISSING']);
  const noTokAuto = resolveExecutionMode({ requestedMode: 'auto', keywordsCount: 1, estimatedPins: 100, env: {} });
  assert.deepEqual([noTokAuto.mode, noTokAuto.status, noTokAuto.error], ['fleet', 503, 'GITHUB_TOKEN_MISSING']);
  const explicitDirect = resolveExecutionMode({ requestedMode: 'direct', env: {} });
  assert.deepEqual([explicitDirect.mode, explicitDirect.error], ['direct', undefined]);
  const patAuto = resolveExecutionMode({ requestedMode: 'auto', env: { GITHUB_PAT: 'pat_tok' } });
  assert.deepEqual([patAuto.mode, patAuto.hasGitHubToken], ['fleet', true]);

  // 2. assertClusterInWorkspace selects folder_id
  const clusterStateSql = createMockSql(() => [{ id: 77, workspace_id: 2, folder_id: 55 }]);
  const clusterMeta = await assertClusterInWorkspace(clusterStateSql, 77, 2);
  assert.equal(clusterMeta.folder_id, 55);
  assert.ok(/SELECT\s+id,\s*workspace_id,\s*folder_id\s+FROM\s+newborn_keyword_clusters/i.test(clusterStateSql.calls[0].sql));

  // 3. HTTP routes: POST /api/newborn/discover fails closed 503 without GITHUB_TOKEN; /auto-run returns 404
  const routeSql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return TWO_WS;
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, execution_mode: 'fleet', newborn_settings: {}, pin_graph_rules: {} }];
    if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 888, workspace_id: 2, status: 'queued', execution_mode: 'fleet' }];
    if (/FROM newborn_keyword_clusters/i.test(q)) return [{ id: 77, workspace_id: 2, folder_id: 55, seed_keyword: 'boho lamp', keywords: [] }];
    if (/FROM keyword_folders/i.test(q)) return [makeFolder(55, 'Newborn Disabled Folder')];
    return [];
  });

  let outboundWithoutToken = 0;
  await withApp({ sql: routeSql, env: {} }, async (appNoToken) => {
    await withMockedGlobalFetch(
      async () => { outboundWithoutToken += 1; return new Response('{}', { status: 200 }); },
      async () => {
        const disc503 = await appNoToken.inject({ method: 'POST', url: '/api/newborn/discover', headers: wsHeaders(2), payload: JSON.stringify({ seed_queries: ['boho lamp'] }) });
        assert.deepEqual([disc503.statusCode, disc503.json().error], [503, 'GITHUB_TOKEN_MISSING']);
        const auto404 = await appNoToken.inject({ method: 'POST', url: '/api/newborn/auto-run', headers: wsHeaders(2), payload: JSON.stringify({ seed_queries: ['boho lamp'] }) });
        assert.equal(auto404.statusCode, 404, 'Retired POST /api/newborn/auto-run must return 404');
      }
    );
    assert.equal(outboundWithoutToken, 0);
  });

  // 4. With GITHUB_TOKEN: /discover dispatches newborn-hunter.yml (202); /cluster/hunt inherits disabled folder_id=55 -> 409
  const dispatchedUrls = [];
  await withApp({ sql: routeSql, env: GH_ENV }, async (appWithToken) => {
    await withMockedGlobalFetch(
      async (url) => { dispatchedUrls.push(String(url)); return new Response(null, { status: 204 }); },
      async () => {
        const disc202 = await appWithToken.inject({ method: 'POST', url: '/api/newborn/discover', headers: wsHeaders(2), payload: JSON.stringify({ seed_queries: ['boho lamp'] }) });
        assert.equal(disc202.statusCode, 202);
        const discJson = disc202.json();
        assert.deepEqual([discJson.execution_mode, discJson.workflow, dispatchedUrls.length], ['fleet', 'newborn-hunter.yml', 1]);
        assert.ok(dispatchedUrls[0].includes('newborn-hunter.yml'));

        const clusterHunt409 = await appWithToken.inject({ method: 'POST', url: '/api/newborn/cluster/hunt', headers: wsHeaders(2), payload: JSON.stringify({ cluster_id: 77, keywords: ['boho lamp'] }) });
        assert.deepEqual([clusterHunt409.statusCode, clusterHunt409.json().error, dispatchedUrls.length], [409, 'CAMPAIGN_NEWBORN_CRAWL_DISABLED', 1]);
      }
    );
  });
}

export async function runNewbornPhase4A3FolderGateTests() {
  const disabledClusterSql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return TWO_WS;
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, execution_mode: 'fleet', newborn_settings: {}, pin_graph_rules: {} }];
    if (/FROM newborn_runs/i.test(q)) return [{ id: 901, workspace_id: 2, folder_id: 55, cluster_id: 77, status: 'queued', run_type: 'discovery', selected_keywords: ['boho lamp'], seed_queries: ['boho lamp'], config_snapshot: {}, shards_total: 1 }];
    if (/FROM newborn_keyword_clusters/i.test(q)) return [{ id: 77, workspace_id: 2, folder_id: 55, seed_keyword: 'boho lamp', keywords: [{ keyword: 'boho lamp' }] }];
    if (/is_active_newborn/i.test(q)) return [{ id: 55, is_active_newborn: false }];
    if (/FROM keyword_folders/i.test(q)) return [makeFolder(55, 'Disabled Newborn')];
    return [];
  });

  // 1. assertNewbornFolderEnabled throws 409 directly
  await assert.rejects(() => assertNewbornFolderEnabled(disabledClusterSql, 55, 2), (e) => e?.status === 409 && e?.code === 'CAMPAIGN_NEWBORN_CRAWL_DISABLED');

  // 2. Without GITHUB_TOKEN / body.keywords, routes return 409 upfront (BEFORE 400/503), retired return 404, invalid mode returns 400
  let outboundDials = 0;
  await withApp({ sql: disabledClusterSql, env: {} }, async (noTokApp) => {
    await withMockedGlobalFetch(
      async () => { outboundDials += 1; return new Response(null, { status: 204 }); },
      async () => {
        const post2 = (url, body) => noTokApp.inject({ method: 'POST', url, headers: wsHeaders(2), payload: JSON.stringify(body) });
        const bareCluster409 = await post2('/api/newborn/cluster/hunt', { cluster_id: 77 });
        assert.deepEqual([bareCluster409.statusCode, bareCluster409.json().error], [409, 'CAMPAIGN_NEWBORN_CRAWL_DISABLED']);
        assert.equal((await post2('/api/newborn/discover', { folder_id: 55, seed_queries: ['boho lamp'] })).statusCode, 409);
        assert.equal((await post2('/api/newborn/snowball', { folder_id: 55, seed_pin_ids: ['123456789012'] })).statusCode, 404);
        assert.equal((await post2('/api/newborn/auto-run', { folder_id: 55 })).statusCode, 404);
        assert.equal((await post2('/api/newborn/fleet-dispatch', { folder_id: 55, mode: 'discovery' })).statusCode, 409);
        assert.equal((await post2('/api/newborn/fleet-dispatch', { run_id: 901, mode: 'db_run' })).statusCode, 409);
        assert.equal((await post2('/api/newborn/fleet-dispatch', { cluster_id: 77, mode: 'discovery' })).statusCode, 409);
        const fdBadMode400 = await post2('/api/newborn/fleet-dispatch', { mode: 'bogus_mode' });
        assert.deepEqual([fdBadMode400.statusCode, fdBadMode400.json().error], [400, 'BAD_REQUEST']);
      }
    );
    assert.equal(outboundDials, 0);
  });

  // 3. Bare cluster/hunt { cluster_id } on enabled folder falls back to clusterRow.keywords and dispatches fleet 202
  const enabledClusterSql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return TWO_WS;
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, execution_mode: 'fleet', newborn_settings: {}, pin_graph_rules: {} }];
    if (/FROM newborn_keyword_clusters/i.test(q)) return [{ id: 78, workspace_id: 2, folder_id: 56, seed_keyword: 'boho lamp', keywords: [{ keyword: 'boho lamp' }, { keyword: 'rattan lamp' }] }];
    if (/FROM keyword_folders/i.test(q)) return [makeFolder(56, 'Enabled Newborn', { newborn: true })];
    if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 902, workspace_id: 2, folder_id: 56, status: 'queued', execution_mode: 'fleet' }];
    return [];
  });
  await withApp({ sql: enabledClusterSql, env: { GITHUB_PAT: 'pat_tok', GITHUB_REPOSITORY: 'owner/repo' } }, async (enabledApp) => {
    const okBareCluster = await withMockedGlobalFetch(
      async () => new Response(null, { status: 204 }),
      () => enabledApp.inject({ method: 'POST', url: '/api/newborn/cluster/hunt', headers: wsHeaders(2), payload: JSON.stringify({ cluster_id: 78 }) })
    );
    assert.deepEqual([okBareCluster.statusCode, okBareCluster.json().selected_keywords_count], [202, 2]);
  });

  // 4. enqueueNewbornRun & createFleetBackedNewbornRun derive effectiveFolderId from clusterRow.folder_id
  await assert.rejects(() => enqueueNewbornRun(disabledClusterSql, { workspaceId: 2, clusterId: 77, seedQueries: ['boho lamp'] }), (e) => e?.status === 409 && e?.code === 'CAMPAIGN_NEWBORN_CRAWL_DISABLED');
  await assert.rejects(() => createFleetBackedNewbornRun(disabledClusterSql, { workspaceId: 2, clusterId: 77, seedQueries: ['boho lamp'], env: GH_ENV }), (e) => e?.status === 409 && e?.code === 'CAMPAIGN_NEWBORN_CRAWL_DISABLED');
  const fleetCreated = await withMockedGlobalFetch(
    async () => new Response(null, { status: 204 }),
    () => createFleetBackedNewbornRun(enabledClusterSql, { workspaceId: 2, clusterId: 78, seedQueries: ['boho lamp'], env: GH_ENV })
  );
  assert.equal(fleetCreated.ok, true);
  const insertRunCall = enabledClusterSql.calls.find((c) => /INSERT INTO newborn_runs/i.test(c.sql));
  assert.ok(insertRunCall && insertRunCall.values.includes(56));

  // 5. Stage 0 runNewbornFleetDispatch blocks resolvedClusterId tied to disabled folder (both db_run and non-db_run)
  const stage0BlockedDisc = await runNewbornFleetDispatch({
    sql: disabledClusterSql, parsedArgs: { targetMode: 'discovery', clusterId: 77, seedQueries: ['boho lamp'], force: true, workspaceId: 2 }, env: {}
  });
  assert.deepEqual([stage0BlockedDisc.skipReason, stage0BlockedDisc.taskCount], ['folder_paused_or_blocked', 0]);

  const dbRunNoFolderSql = createMockSql((q) => {
    if (/FROM newborn_runs/i.test(q)) return [{ id: 905, workspace_id: 2, folder_id: null, cluster_id: 77, status: 'queued', run_type: 'discovery', selected_keywords: ['boho lamp'], config_snapshot: {}, shards_total: 1 }];
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, newborn_settings: {}, pin_graph_rules: {} }];
    if (/COUNT\(\*\)::int AS total/i.test(q)) return [{ total: 0 }];
    if (/FROM newborn_keyword_clusters/i.test(q)) return [{ folder_id: 55 }];
    if (/is_active_newborn/i.test(q)) return [{ id: 55, is_active_newborn: false }];
    return [];
  });
  const stage0BlockedDbRun = await runNewbornFleetDispatch({
    sql: dbRunNoFolderSql, parsedArgs: { targetMode: 'db_run', runId: 905, force: true, workspaceId: 2 }, env: {}
  });
  assert.deepEqual([stage0BlockedDbRun.skipReason, stage0BlockedDbRun.taskCount], ['folder_paused_or_blocked', 0]);
  const cancelUpdate = dbRunNoFolderSql.calls.find((c) => /UPDATE newborn_runs/i.test(c.sql) && /status\s*=\s*'cancelled'/i.test(c.sql));
  assert.ok(cancelUpdate && cancelUpdate.values.includes(905));
}

export async function runNewbornMetadataPausedFolderTests() {
  const filterSql = ACTIVE_NEWBORN_CAMPAIGN_FILTER_SQL('kf');
  for (const tok of [/pause_newborn/i, /pause_crawlers/i, /block_fleet/i, /newborn_crawl_enabled/i]) {
    assert.match(filterSql, tok);
  }
  assert.equal(isCampaignFolderMetadataPaused({ status: 'active' }), false);
  assert.equal(isCampaignFolderMetadataPaused('{"pause_crawlers":true}'), true);
  assert.equal(isCampaignFolderMetadataPaused({ pause_newborn: true }), false);
  assert.equal(isNewbornFolderPaused({ newborn_crawl_enabled: true, metadata: '{"pause_newborn":true}' }), true);
  assert.equal(isNewbornFolderPaused({ newborn_crawl_enabled: true, metadata: { status: 'active' } }), false);
  assert.equal(isNewbornFolderPaused({ newborn_crawl_enabled: false, metadata: {} }), true);

  for (const meta of [{ status: 'paused' }, { status: 'archived' }, { pause_crawlers: true }, { block_fleet: true }, { pause_newborn: true }]) {
    assert.equal(isCampaignFolderMetadataPaused(meta), !meta.pause_newborn);
    assert.equal(isNewbornFolderPaused({ newborn_crawl_enabled: true, metadata: meta }), true);
    const pausedSql = createMockSql((q) => (/FROM keyword_folders/i.test(q) ? [makeFolder(61, 'Paused Meta Folder', { newborn: true, metadata: meta })] : []));
    await assert.rejects(() => assertNewbornFolderEnabled(pausedSql, 61, 2), (e) => e?.status === 409 && e?.code === 'FOLDER_CRAWLING_PAUSED');
    await assert.rejects(() => enqueueNewbornRun(pausedSql, { workspaceId: 2, folderId: 61, seedQueries: ['boho lamp'] }), (e) => e?.status === 409 && e?.code === 'FOLDER_CRAWLING_PAUSED');

    let dials = 0;
    await withMockedGlobalFetch(
      async () => { dials++; return new Response(null, { status: 204 }); },
      async () => {
        await assert.rejects(
          () => createFleetBackedNewbornRun(pausedSql, { workspaceId: 2, folderId: 61, seedQueries: ['boho lamp'], env: GH_ENV }),
          (e) => e?.status === 409 && e?.code === 'FOLDER_CRAWLING_PAUSED'
        );
      }
    );
    assert.equal(dials, 0);
    assert.equal(pausedSql.calls.some((c) => /INSERT INTO newborn_runs/i.test(c.sql)), false);
  }

  // Route-level 409 verification across Newborn HTTP endpoints for metadata pause_newborn: true
  const routeSql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return TWO_WS;
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, execution_mode: 'fleet', newborn_settings: {}, pin_graph_rules: {} }];
    if (/FROM newborn_keyword_clusters/i.test(q)) return [{ id: 88, workspace_id: 2, folder_id: 61, seed_keyword: 'boho lamp', keywords: [{ keyword: 'boho lamp' }] }];
    if (/FROM keyword_folders/i.test(q)) return [makeFolder(61, 'Paused Newborn', { newborn: true, metadata: { pause_newborn: true } })];
    return [];
  });
  let routeDials = 0;
  await withApp({ sql: routeSql, env: GH_ENV }, async (app) => {
    await withMockedGlobalFetch(
      async () => { routeDials++; return new Response(null, { status: 204 }); },
      async () => {
        for (const [url, body] of [
          ['/api/newborn/discover', { folder_id: 61, seed_queries: ['boho lamp'] }],
          ['/api/newborn/cluster/hunt', { cluster_id: 88 }],
          ['/api/newborn/fleet-dispatch', { folder_id: 61, mode: 'discovery' }]
        ]) {
          assert.equal((await app.inject({ method: 'POST', url, headers: wsHeaders(2), payload: JSON.stringify(body) })).statusCode, 409);
        }
        for (const retiredUrl of ['/api/newborn/snowball', '/api/newborn/auto-run']) {
          assert.equal((await app.inject({ method: 'POST', url: retiredUrl, headers: wsHeaders(2), payload: JSON.stringify({ folder_id: 61 }) })).statusCode, 404);
        }
      }
    );
    assert.equal(routeDials, 0);
    assert.equal(routeSql.calls.some((c) => /INSERT INTO newborn_runs/i.test(c.sql)), false);
  });
}
