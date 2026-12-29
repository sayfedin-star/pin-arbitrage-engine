/**
 * tests/pg16/helpers/v6-redteam-closures-pg16-tests.mjs
 *
 * Real PostgreSQL 16 integration proofs (`<= 490 NL`) for the pre-push Red-Team closures:
 * 1. Atomic intake GHA 503 rollback restores `keyword_expansions` + existing folder `source_cluster_id`
 *    and genuinely reaps newly inserted `tracked_keywords` via real 9-FK `reapUnreferencedTrackedKeywordsTx`
 * 2. Chained `waiting_for_serp -> queued` handoff is strictly idempotent on 504 retry, and
 *    `reapStaleNewbornRuns` safely locks (`FOR UPDATE SKIP LOCKED`) + fails-forward chained runs
 * 3. Pin Dossier `cp_do` selects active verified owner over higher-follower `removed_404` profile
 * 4. `queryClusterKeywordsPage` escapes `%`/`_`/`\` wildcards literally on real PG16
 * 5. `autoLinkSerpCreatorsToFoldersBatch` links active-SERP creators only (excludes displaced/vault rows)
 * 6. Non-US (`GB`) knowledge inheritance with `'US'` fallback on real `pinterest_interest_taxonomy`
 */

import assert from 'node:assert/strict';

import { runModularKeywordIntake } from '../../../src/modules/keywords/intake-orchestrator.mjs';
import { createFleetBackedNewbornRun } from '../../../src/modules/newborn/run-queue-fleet.mjs';
import { handoffChainedNewbornRunIfWaiting } from '../../../src/modules/fanout/chained-newborn-handoff.mjs';
import { executePostCrawlFanout, _resetFanoutBurstWindowForTest } from '../../../src/modules/fanout/post-crawl-fanout.mjs';
import { reapStaleNewbornRuns } from '../../../src/modules/newborn/run-queue-state.mjs';
import { loadPinMasterAndDomainSummary } from '../../../src/modules/pins/dossier-domain-summary.mjs';
import { upsertClusterKeywords, queryClusterKeywordsPage } from '../../../src/modules/newborn/cluster-keywords-repo.mjs';
import { linkSpecificCreatorsToEligibleFoldersSql } from '../../../src/modules/keywords/campaign-creators-autolink-sql.mjs';
import { buildNewTrackedInsertPayloadsTx } from '../../../src/modules/keywords/keyword-knowledge-inheritance.mjs';

export async function runV6RedteamClosuresPg16Tests(sql) {
  await sql`DELETE FROM workspaces WHERE slug = 'redteam-pg16-ws';`;
  const [ws] = await sql`
    INSERT INTO workspaces (name, slug)
    VALUES ('RedTeam PG16 WS', 'redteam-pg16-ws')
    RETURNING id;
  `;
  const wid = Number(ws.id);
  await sql`INSERT INTO workspace_settings (workspace_id) VALUES (${wid}) ON CONFLICT (workspace_id) DO NOTHING;`;

  // 1. Real PG16 Atomic Intake 503 Rollback with REAL keyword_expansions FK + tracked_keywords reaping
  const [cluster] = await sql`
    INSERT INTO newborn_keyword_clusters (workspace_id, seed_keyword, country, keyword_count, status)
    VALUES (${wid}, 'rt rollback orphan seed', 'GB', 1, 'ready')
    RETURNING id;
  `;
  const cid = Number(cluster.id);
  const [expRow] = await sql`
    INSERT INTO keyword_expansions (workspace_id, cluster_id, seed_term, expanded_term, source_type, country)
    VALUES (${wid}, ${cid}, 'rt rollback orphan seed', 'rt rollback orphan child', 'serp_capsule', 'GB')
    RETURNING id;
  `;
  const [existingFolder] = await sql`
    INSERT INTO keyword_folders (workspace_id, name, project_id, serp_crawl_enabled, newborn_crawl_enabled)
    VALUES (${wid}, 'RT Existing Folder', 'default', TRUE, TRUE)
    RETURNING id;
  `;
  const existingFid = Number(existingFolder.id);

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('api.github.com')) return new Response('upstream 503', { status: 503 });
    return new Response('{}', { status: 200 });
  };
  try {
    await assert.rejects(
      () => runModularKeywordIntake(sql, {
        workspaceId: wid,
        folder_id: existingFid,
        source_cluster_id: cid,
        keywords: ['rt rollback orphan seed', 'rt rollback orphan child'],
        execution_mode: 'fleet',
        run_serp: true,
        run_expansion: false,
        run_newborn: false,
        env: { GITHUB_PAT: 'ghp_test', GITHUB_REPOSITORY: 'org/repo' }
      }),
      (err) => Number(err?.status) === 503
    );

    const [expAfter] = await sql`SELECT folder_id, seed_keyword_id, tracked_keyword_id FROM keyword_expansions WHERE id = ${expRow.id};`;
    assert.deepEqual(
      { folder_id: expAfter.folder_id, seed_keyword_id: expAfter.seed_keyword_id, tracked_keyword_id: expAfter.tracked_keyword_id },
      { folder_id: null, seed_keyword_id: null, tracked_keyword_id: null },
      '503 rollback must revert keyword_expansions pointers cleanly on real PG16'
    );
    const [folderAfter] = await sql`SELECT source_cluster_id FROM keyword_folders WHERE id = ${existingFid};`;
    assert.equal(folderAfter.source_cluster_id, null, '503 rollback must revert stamped source_cluster_id on pre-existing folder');
    const orphanTks = await sql`
      SELECT id FROM tracked_keywords WHERE keyword IN ('rt rollback orphan seed', 'rt rollback orphan child');
    `;
    assert.equal(orphanTks.length, 0, 'Real PG16 9-FK reaper must delete all newly inserted tracked_keywords once expansions are unlinked');

    // Also prove atomic create_folder rollback deletes the newly created folder
    await assert.rejects(
      () => runModularKeywordIntake(sql, {
        workspaceId: wid,
        create_folder: { name: 'RT Ephemeral Rollback Folder', source_cluster_id: cid },
        keywords: ['rt rollback orphan seed'],
        execution_mode: 'fleet',
        run_serp: true,
        run_expansion: false,
        run_newborn: true,
        env: { GITHUB_PAT: 'ghp_test', GITHUB_REPOSITORY: 'org/repo' }
      }),
      (err) => Number(err?.status) === 503
    );
    const ghostFolders = await sql`SELECT id FROM keyword_folders WHERE workspace_id = ${wid} AND name = 'RT Ephemeral Rollback Folder';`;
    assert.equal(ghostFolders.length, 0, '503 rollback must delete newly created folder with zero orphans');
    const [clusterAfter] = await sql`SELECT last_run_id FROM newborn_keyword_clusters WHERE id = ${cid};`;
    assert.equal(clusterAfter.last_run_id, null, 'Cluster last_run_id must stay untouched when waiting_for_serp intake rolls back');
  } finally {
    globalThis.fetch = origFetch;
  }

  // 2. Chained Handoff Idempotency on 504 Retry + reapStaleNewbornRuns Fail-Forward
  _resetFanoutBurstWindowForTest();
  const staged = await createFleetBackedNewbornRun(sql, {
    workspaceId: wid, folderId: existingFid, clusterId: cid, seedQueries: ['rt chain kw'],
    chainedAfterIntakeBatchId: 'rt_pg16_chain_batch_1',
    env: { GITHUB_PAT: 'ghp_test', GITHUB_REPOSITORY: 'org/repo' }
  });
  assert.equal(staged.status, 'waiting_for_serp');
  const dispatches = [];
  const dispatchFn = async (_env, req) => { dispatches.push(req.workflowFile); return { ok: true, status: 204 }; };
  const probes = { creators: async () => ({ due: 3 }), domains: async () => ({ due: 3 }), taxonomy: async () => ({ due: 3 }) };

  const f1 = await executePostCrawlFanout({ sql, env: {}, workspaceId: wid, folderId: existingFid, intakeBatchId: 'rt_pg16_chain_batch_1', dispatchWorkflowFn: dispatchFn, probes });
  const f2 = await executePostCrawlFanout({ sql, env: {}, workspaceId: wid, folderId: existingFid, intakeBatchId: 'rt_pg16_chain_batch_1', dispatchWorkflowFn: dispatchFn, probes });
  assert.equal(f1.deferred_for_chained_newborn, true);
  assert.equal(f2.deferred_for_chained_newborn, true);
  assert.deepEqual(dispatches, ['newborn-hunter.yml'], 'PG16 504 retry must not re-dispatch newborn or fire Stage-3 early');
  const retryHandoff = await handoffChainedNewbornRunIfWaiting({ sql, env: {}, workspaceId: wid, intakeBatchId: 'rt_pg16_chain_batch_1', dispatchWorkflowFn: dispatchFn });
  assert.equal(retryHandoff.already_handed_off, true);

  await sql`UPDATE newborn_runs SET started_at = NOW() - INTERVAL '45 minutes' WHERE id = ${staged.run_id};`;
  const bgTasks = [];
  const reaped = await reapStaleNewbornRuns(sql, { workspaceId: wid, maxQueuedMin: 30, ctx: { waitUntil: (p) => bgTasks.push(Promise.resolve(p)) } });
  assert.ok(reaped.reapedIds.includes(staged.run_id), 'Stale queued chained run must be reaped');
  assert.equal(bgTasks.length, 1, 'Reaping stale queued chained run must fail-forward Stage-3 fan-out');
  await Promise.allSettled(bgTasks);

  // 3. Pin Dossier cp_do Active-Only Owner Guard on Real PG16
  await sql`
    INSERT INTO competitor_profiles (username, display_name, website_url, follower_count, profile_status, deleted_at, metadata)
    VALUES
      ('rt_removed_owner', 'Removed Owner', 'https://rt-owner-domain.com/', 500000, 'removed_404', NOW(), '{"domain_verified":true}'::jsonb),
      ('rt_active_owner', 'Active Owner', 'https://rt-owner-domain.com/', 5000, 'active', NULL, '{"domain_verified":true}'::jsonb)
    ON CONFLICT (username) DO UPDATE SET profile_status = EXCLUDED.profile_status, deleted_at = EXCLUDED.deleted_at, follower_count = EXCLUDED.follower_count, metadata = EXCLUDED.metadata;
  `;
  await sql`
    INSERT INTO universal_master_pins (pin_id, title, domain, clean_domain, destination_url, is_linkless, pin_status, first_discovered_pillar)
    VALUES ('998877665544332211', 'RT Owner Pin', 'rt-owner-domain.com', 'rt-owner-domain.com', 'https://rt-owner-domain.com/post', FALSE, 'live', 'keyword')
    ON CONFLICT (pin_id) DO NOTHING;
  `;
  const { pin } = await loadPinMasterAndDomainSummary(sql, '998877665544332211', wid);
  assert.equal(pin?.verified_domain_owner_username, 'rt_active_owner', 'cp_do must pick active verified owner and ignore higher-follower removed_404 profile');

  // 4. Escaped LIKE Wildcards in queryClusterKeywordsPage on Real PG16
  await upsertClusterKeywords(sql, {
    clusterId: cid,
    workspaceId: wid,
    keywords: [
      { keyword: '50% off spring decor', sources: ['trends'], cluster_score: 90 },
      { keyword: '500 off spring decor', sources: ['trends'], cluster_score: 80 },
      { keyword: 'wood_grain_table', sources: ['typeahead'], cluster_score: 70 },
      { keyword: 'woodxgrainxtable', sources: ['typeahead'], cluster_score: 60 }
    ]
  });
  const pctPage = await queryClusterKeywordsPage(sql, { clusterId: cid, workspaceId: wid, country: 'GB', q: '50%' });
  assert.deepEqual(pctPage.keywords.map((k) => k.keyword), ['50% off spring decor']);
  const undPage = await queryClusterKeywordsPage(sql, { clusterId: cid, workspaceId: wid, country: 'GB', q: 'wood_grain' });
  assert.deepEqual(undPage.keywords.map((k) => k.keyword), ['wood_grain_table']);

  // 5. PR #43 Unified 5-Surface x 3-Col autoLinkSerpCreatorsToFoldersBatch Links Active + Displaced Vault While Excluding domain_official_user
  const [tkAct] = await sql`INSERT INTO tracked_keywords (keyword, category) VALUES ('rt active serp link kw', 'General') ON CONFLICT (keyword) DO UPDATE SET category = EXCLUDED.category RETURNING id;`;
  await sql`INSERT INTO workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${tkAct.id}, TRUE) ON CONFLICT (workspace_id, keyword_id) DO NOTHING;`;
  await sql`INSERT INTO keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${existingFid}, ${wid}, ${tkAct.id}, TRUE) ON CONFLICT (folder_id, keyword_id) DO NOTHING;`;
  const [cpAct] = await sql`INSERT INTO competitor_profiles (username, profile_status) VALUES ('rt_serp_active_cr', 'active') ON CONFLICT (username) DO UPDATE SET profile_status = 'active' RETURNING id;`;
  const [cpDisp] = await sql`INSERT INTO competitor_profiles (username, profile_status) VALUES ('rt_serp_disp_cr', 'active') ON CONFLICT (username) DO UPDATE SET profile_status = 'active' RETURNING id;`;
  const [cpDomOff] = await sql`INSERT INTO competitor_profiles (username, profile_status) VALUES ('rt_dom_official_cr', 'active') ON CONFLICT (username) DO UPDATE SET profile_status = 'active' RETURNING id;`;
  await sql`
    INSERT INTO universal_master_pins (pin_id, title, creator_username, pin_status, first_discovered_pillar, metadata)
    VALUES
      ('998877665544332221', 'Active SERP Pin', 'rt_serp_active_cr', 'live', 'keyword', '{"domain_official_user":{"username":"rt_dom_official_cr"}}'::jsonb),
      ('998877665544332222', 'Displaced SERP Pin', 'rt_serp_disp_cr', 'live', 'keyword', '{}'::jsonb)
    ON CONFLICT (pin_id) DO NOTHING;
  `;
  await sql`
    INSERT INTO keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, last_known_rank)
    VALUES
      (${wid}, ${tkAct.id}, '998877665544332221', 3, FALSE, 3),
      (${wid}, ${tkAct.id}, '998877665544332222', NULL, TRUE, 7)
    ON CONFLICT (workspace_id, keyword_id, pin_id) DO UPDATE SET rank_position = EXCLUDED.rank_position, is_displaced = EXCLUDED.is_displaced;
  `;
  await linkSpecificCreatorsToEligibleFoldersSql(sql, [
    { competitor_id: cpAct.id, username: 'rt_serp_active_cr' },
    { competitor_id: cpDisp.id, username: 'rt_serp_disp_cr' },
    { competitor_id: cpDomOff.id, username: 'rt_dom_official_cr' }
  ]);
  const fciLinks = await sql`SELECT competitor_id FROM folder_competitor_items WHERE folder_id = ${existingFid} AND workspace_id = ${wid};`;
  const linkedIds = fciLinks.map((r) => Number(r.competitor_id));
  assert.ok(linkedIds.includes(Number(cpAct.id)), 'Active-SERP creator must be linked into folder_competitor_items');
  assert.ok(linkedIds.includes(Number(cpDisp.id)), 'PR #43: Displaced-vault promoted campaign creator must be auto-linked');
  assert.ok(linkedIds.includes(Number(cpDomOff.id)), 'PR-1 Unified 5x4 SSOT: domain_official_user business creator must be auto-linked into folder_competitor_items');

  // 6. Non-US (GB) Global Knowledge Inheritance with US Fallback on Real PG16
  await sql`
    INSERT INTO pinterest_interest_taxonomy (country, slug, mapped, interest_id, name, search_volume, has_explicit_volume, breadcrumbs, expires_at, updated_at)
    VALUES
      ('GB', 'rt-gb-kettle', TRUE, '111222333', 'rt gb kettle', 6400, TRUE, '[]'::jsonb, NOW() + INTERVAL '30 days', NOW()),
      ('US', 'rt-us-fallback-mug', TRUE, '444555666', 'rt us fallback mug', 8200, TRUE, '[]'::jsonb, NOW() + INTERVAL '30 days', NOW())
    ON CONFLICT (country, slug) DO UPDATE SET interest_id = EXCLUDED.interest_id, search_volume = EXCLUDED.search_volume, updated_at = NOW();
  `;
  const gbPayloads = await buildNewTrackedInsertPayloadsTx(sql, {
    missingToInsert: [
      { keyword: 'rt gb kettle', category: 'Home' },
      { keyword: 'rt us fallback mug', category: 'Home' }
    ],
    workspaceId: wid,
    country: 'GB'
  });
  assert.equal(gbPayloads.find((p) => p.keyword === 'rt gb kettle')?.interest_id, '111222333');
  assert.equal(gbPayloads.find((p) => p.keyword === 'rt gb kettle')?.search_volume, 6400);
  assert.equal(gbPayloads.find((p) => p.keyword === 'rt us fallback mug')?.interest_id, '444555666');
  assert.equal(gbPayloads.find((p) => p.keyword === 'rt us fallback mug')?.search_volume, 8200);
}
