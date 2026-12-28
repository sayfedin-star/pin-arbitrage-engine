/**
 * tests/24-stage1-isolation-locks.test.mjs
 *
 * Stage 1 Forensic Remediation Regression Suite:
 * P0-1.1a/b, P1-1.1b/c/d/g/h/i, P2-1.1a/b, P2-1.2b (domains), P2-1.2c (folders-read-sql).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { buildTargetPinSeeds } from '../scripts/cluster-intelligence.mjs';
import { crawlSeed } from '../scripts/lib/cluster-intel-crawl.mjs';
import { fetchDueOwnedClusterSeeds, recordCampaignRelatedPins, evaluateSeedDedupBeforeCrawl } from '../scripts/lib/cluster-intel-campaign.mjs';
import { runStage1ExpansionSlice } from '../scripts/lib/keyword-fleet-expansion.mjs';
import { runNewbornFleetWorker } from '../scripts/lib/newborn-fleet-worker.mjs';
import { resolveSerpCookieForKeyword, runPhase1ASerpHarvestForKeyword } from '../scripts/lib/keyword-velocity-db.mjs';
import { bulkCreateClusterSeedsService } from '../src/modules/related-pins/seed-writer.mjs';
import { runGlobalKeywordSweepMode } from '../scripts/lib/keyword-velocity-mode-a.mjs';
import { runSingleKeywordPartitionMode } from '../scripts/lib/keyword-velocity-mode-b.mjs';
import { runFolderPinPartitionMode } from '../scripts/lib/keyword-velocity-modes-bc.mjs';
import { runSingleAccountSwarm } from '../scripts/lib/creator-velocity-swarm.mjs';
import { assertPinVisibleWithAnchor, queryWorkspaceOwnedPinIds } from '../src/modules/workspaces/ownership-sql.mjs';
import { assertPinSoleOwnerForDestructiveOp } from '../src/modules/workspaces/pin-admission-sql.mjs';
import { listCampaignPinGraphSeeds, removeCampaignPinGraphSeed } from '../src/modules/workspaces/pin-graph-seeds-service.mjs';
import { reapOrphanedCreatorsAfterUnlink, reapOrphanedKeywordsAfterUnlink, deleteWorkspaceWithOrphanReap } from '../src/modules/workspaces/entity-lifecycle.mjs';
import { listFolderCreatorsWithDiscovery, autoDiscoverFolderCreatorsForKeyword } from '../src/modules/keywords/folders-creators-discovery.mjs';
import { getKeywordDisplacedPins, ignoreAndRemoveSerpPinForTest as ignoreAndRemoveSerpPin } from '../src/modules/keywords/displaced-and-tombstones.mjs';
import { batchAddKeywordsToFolder } from '../src/modules/keywords/folders-crud.mjs';
import { queryFoldersListWithCounts } from '../src/modules/keywords/folders-read-sql.mjs';
import { queryDomainSerpPins, queryDomainMasterPins } from '../src/modules/domains/dossier-blueprint-queries.mjs';
import { buildModularFilterAndSortSql, formatDomainsLeaderboardResponse } from '../src/modules/domains/rollup-filter-format.mjs';
import { planSeedDedupAndReuse } from '../src/modules/related-pins/rule-evaluator.mjs';
import { crossoverCache, pulseMemoryCache, buildFolderCacheKey } from '../src/lib/cache-registry.mjs';
import { getCachedOrFetch } from '../src/http/security-and-response.mjs';
import { encryptSecret, buildWorkspaceCookieAad } from '../src/lib/secret-crypto.mjs';
import { TEST_API_KEY, createMockSql } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

const WORKSPACES_FIXTURE = [
  { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];
const WS_HEADERS = (wid) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });

function unwrapJsonbVal(raw) {
  if (raw && typeof raw === 'object') return raw.__jsonb ? raw.value : raw;
  if (typeof raw === 'string' && (raw.startsWith('[') || raw.startsWith('{'))) {
    try { return JSON.parse(raw); } catch (_) {}
  }
  return null;
}

describe('24. Stage 1 — P0-1.1a Standalone seed_deep & Scripts WS1 Fallback Sweep', () => {
  it('propagates workspace_id on standalone baseSeed and fails closed in crawlSeed / fleet helpers when workspace_id is missing', async () => {
    const seeds = buildTargetPinSeeds(['900000000001'], {
      existingMap: new Map([['900000000001', { pin_id: '900000000001', label: 'Target Pin Override', is_competitor: false, velocity: 0, last_crawled_at: null }]]),
      campaignLinksByPin: new Map(), workspaceFilterId: 2, folderFilterId: 20
    });
    assert.deepEqual([seeds.length, seeds[0].workspace_id, seeds[0].folder_id], [1, 2, 20]);

    let fetchAttempted = false;
    const failClosedSql = createMockSql(() => []);
    await assert.rejects(() => crawlSeed(failClosedSql, { pin_id: '900000000001', label: 'No WS' }, {
      fetchImpl: async () => { fetchAttempted = true; return new Response('{}', { status: 200 }); }, skipDelay: true
    }), RangeError);
    assert.equal(fetchAttempted, false, 'crawlSeed must perform 0 HTTP requests when workspace_id is missing');
    assert.equal(failClosedSql.calls.length, 0, 'crawlSeed must perform 0 DB queries when workspace_id is missing');

    const testEncKey = 'a'.repeat(64);
    const ws2CookieEnc = encryptSecret('_pinterest_sess=ws2_capsule_tok; _auth=1', {
      aad: buildWorkspaceCookieAad(2),
      env: { COOKIE_ENCRYPTION_KEY: testEncKey }
    });
    const ws2Sql = createMockSql((q) => {
      if (/FROM workspace_cookie_pool/i.test(q)) {
        return [{ id: 7, workspace_id: 2, label: 'WS2', cookie_enc: ws2CookieEnc, cookie_health: 'valid', is_enabled: true }];
      }
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, pin_graph_rules: { engine_mode: 'personalized' } }];
      if (/INSERT INTO keyword_expansions/i.test(q)) return [{ id: 1 }];
      return [];
    });
    const crawlRes = await crawlSeed(ws2Sql, seeds[0], {
      fetchImpl: async () => new Response(JSON.stringify({
        resource_response: {
          data: [
            { type: 'explorearticle', title: 'Fall Baking Ideas', url: '/search/pins/?q=fall+baking+ideas' },
            { id: '900000000099', type: 'pin', title: 'Related Apple Pie', repin_count: 42, images: { orig: { url: 'https://i.pinimg.com/originals/aa/bb/cc/pie.jpg', width: 800, height: 1200 } } }
          ],
          bookmark: '-end-'
        }
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
      env: { COOKIE_ENCRYPTION_KEY: testEncKey },
      skipDelay: true
    });
    assert.equal(crawlRes.totalCandidates, 1);
    const cookieRead = ws2Sql.calls.find((c) => /FROM workspace_cookie_pool/i.test(c.sql));
    assert.ok(cookieRead && cookieRead.values.includes(2) && !cookieRead.values.includes(1), 'Cookie lookup must target WS2 only');
    const expWrite = ws2Sql.calls.find((c) => /INSERT INTO keyword_expansions/i.test(c.sql));
    assert.ok(expWrite, 'pin_graph_capsule expansion must execute INSERT INTO keyword_expansions');
    const expRows = unwrapJsonbVal(expWrite.values[0]);
    assert.ok(Array.isArray(expRows) && expRows.length === 1 && expRows[0].workspace_id === 2, 'pin_graph_capsule expansion must persist under WS2');
    assert.equal(expRows.some((r) => r.workspace_id === 1), false, 'pin_graph_capsule expansion must NEVER bleed into WS1');

    const recRes = await recordCampaignRelatedPins(failClosedSql, {
      folderId: 20, seedPinId: '900000000001',
      candidates: [{ candidate_pin_id: '900000000099', repin_count: 200 }],
      rules: { min_repins: 100 }
    });
    assert.equal(recRes.skippedReason, 'invalid_args');
    assert.equal(await runStage1ExpansionSlice(failClosedSql, { expansionKeywords: [{ id: 1, keyword: 'pasta' }] }), null);

    const badRunSql = createMockSql((q) => (/FROM newborn_runs/i.test(q) ? [{ id: 50, run_type: 'discovery', workspace_id: null, status: 'running' }] : []));
    await assert.rejects(() => runNewbornFleetWorker({ sql: badRunSql, parsedArgs: { mode: 'db_run', runId: 50 } }), RangeError);

    // Unowned keyword must NEVER fall back to WS1 cookie or WS1 SERP writes
    const unownedKwSql = createMockSql(() => []);
    const unownedCookie = await resolveSerpCookieForKeyword(unownedKwSql, 404);
    assert.deepEqual(unownedCookie, { cookie: '', cookieId: null, cookieSource: '', workspaceId: null });
    assert.equal(unownedKwSql.calls.some((c) => /FROM workspace_cookie_pool/i.test(c.sql)), false);
    let unownedCrawls = 0;
    const unownedHarvest = await runPhase1ASerpHarvestForKeyword(unownedKwSql, 404, { crawlFn: async () => { unownedCrawls++; return {}; } });
    assert.deepEqual(unownedHarvest.workspaceResults, []);
    assert.equal(unownedHarvest.crawlRes, null);
    assert.equal(unownedCrawls, 0);

    // Global due cluster_seeds sweep resolves owning workspace_id with 14d window & filters unowned rows
    const dueSql = createMockSql(() => [
      { pin_id: '900000000101', label: 'Owned', workspace_id: 2 },
      { pin_id: '900000000102', label: 'Orphan', workspace_id: null }
    ]);
    const dueSeeds = await fetchDueOwnedClusterSeeds(dueSql, { shardIdx: 0, shardTotal: 20 });
    assert.deepEqual(dueSeeds.map((s) => [s.pin_id, s.workspace_id]), [['900000000101', 2]]);
    assert.match(dueSql.calls[0].sql, /MAKE_INTERVAL\(days\s*=>\s*\$\d+::int\)/i);
    assert.equal(dueSql.calls[0].values[0], 14);
    assert.match(dueSql.calls[0].sql, /cpgs\.status = 'crawled'[\s\S]*workspace_creator_tracked_pins/i);
    assert.doesNotMatch(dueSql.calls[0].sql, /competitor_seed_pins/i);
  });
});

describe('24. Stage 1 — P0-1.1b Post-Crawl Seed Gating & Unhydrated Stubs', () => {
  it('gates ownership-sql, pin-admission-sql, and listCampaignPinGraphSeeds strictly on status = crawled', async () => {
    const sql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 20, workspace_id: 2, name: 'WS2 Camp', metadata: {} }];
      if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-06T00:00:00.000Z' }];
      if (/WITH visible_pins/i.test(q)) return [{ pin_id: '900000000111' }];
      if (/WITH caller_links AS/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM seed_rows s/i.test(q)) {
        return [
          {
            folder_id: 20, workspace_id: 2, seed_pin_id: '900000000111', is_manual: true, seed_origin: 'manual',
            source_type: 'manual', status: 'queued', last_crawled_at: null, created_at: '2026-12-06T00:00:00.000Z',
            title: 'Queued &amp; Hydrated Seed', image_url: 'https://i.pinimg.com/queued.jpg',
            domain: 'queued.example', save_count: 9999, repin_count: 555, daily_save_velocity: 88
          },
          {
            folder_id: 20, workspace_id: 2, seed_pin_id: '900000000222', is_manual: true, seed_origin: 'manual',
            source_type: 'manual', status: 'crawled', last_crawled_at: '2026-12-06T02:00:00.000Z', created_at: '2026-12-06T00:00:00.000Z',
            title: 'Crawled &amp; Safe', image_url: 'https://i.pinimg.com/ok.jpg',
            domain: 'safe.example', save_count: 400, repin_count: 50, daily_save_velocity: 12
          }
        ];
      }
      return [];
    });

    await assertPinVisibleWithAnchor(sql, '900000000111', 2);
    const visSql = sql.calls.find((c) => /WITH visible_links/i.test(c.sql)).sql;
    assert.match(visSql, /FROM campaign_pin_graph_seeds cpgs[\s\S]*cpgs\.status = 'crawled'/i);
    assert.equal(/OR cgn\.extracted_at >= cpgs\.created_at/i.test(visSql), false);

    await queryWorkspaceOwnedPinIds(sql, ['900000000111'], 2);
    const ownedSql = sql.calls.find((c) => /WITH visible_pins/i.test(c.sql)).sql;
    assert.match(ownedSql, /FROM campaign_pin_graph_seeds cpgs[\s\S]*cpgs\.status = 'crawled'/i);
    assert.equal(/OR cgn\.extracted_at >= cpgs\.created_at/i.test(ownedSql), false);

    await assertPinSoleOwnerForDestructiveOp(sql, '900000000111', 1);
    const soleSql = sql.calls.find((c) => /WITH caller_links AS/i.test(c.sql)).sql;
    const otherSection = soleSql.slice(soleSql.indexOf('other_ws_links'));
    assert.match(otherSection, /FROM campaign_pin_graph_seeds cpgs WHERE cpgs\.seed_pin_id = \$\d+ AND cpgs\.workspace_id <> \$\d+\s+UNION/i);
    assert.match(otherSection, /JOIN campaign_pin_graph_seeds cpgs ON cpgs\.seed_pin_id = cgn\.seed_pin_id[\s\S]*cpgs\.status = 'crawled'/i);

    const listed = await listCampaignPinGraphSeeds(sql, { folderId: 20, workspaceId: 2 });
    const seedQuerySql = sql.calls.find((c) => /FROM seed_rows s/i.test(c.sql)).sql;
    assert.match(seedQuerySql, /LEFT JOIN universal_master_pins ump\s+ON ump\.pin_id = s\.seed_pin_id/i);
    assert.match(seedQuerySql, /FROM unified_seeds u/i);

    const queuedSeed = listed.find((s) => s.seed_pin_id === '900000000111');
    assert.deepEqual(
      [queuedSeed.status, queuedSeed.title, queuedSeed.image_url, queuedSeed.domain, queuedSeed.save_count, queuedSeed.repin_count, queuedSeed.daily_save_velocity, queuedSeed.last_crawled_at, queuedSeed.is_manual, queuedSeed.can_remove],
      ['queued', 'Queued & Hydrated Seed', 'https://i.pinimg.com/queued.jpg', 'queued.example', 9999, 555, 88, null, true, true]
    );
    const crawledSeed = listed.find((s) => s.seed_pin_id === '900000000222');
    assert.equal(crawledSeed.title, 'Crawled & Safe');
    assert.equal(crawledSeed.domain, 'safe.example');
    assert.equal(crawledSeed.save_count, 400);
  });
});

describe('24. Stage 1 — P1-1.1b/c/d Discovery, Pre-Anchor Metrics & Orphan Reap Locks', () => {
  it('isolates folder creator discovery, anchors all 8 domain dossier metrics, gates displaced SERP on >=2 post-anchor snapshots, and acquires FOR UPDATE on orphan reap', async () => {
    const discSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q) && /WHERE id =/i.test(q)) return [{ id: 20, workspace_id: 2, name: 'WS2 Folder', metadata: {} }];
      if (/FROM folder_creators_serp fcs/i.test(q)) {
        return [{ id: 'serp_new_creator', competitor_id: null, username: 'new_creator', pin_count: 3, active_pin_count: 3, vault_pin_count: 0, has_active_pins: true, monthly_reach: 0, profile_views: 0, last_synced_at: null, is_linked: false, auto_discovered: true }];
      }
      if (/FROM keyword_folder_items kfi/i.test(q) && /JOIN keyword_folders f/i.test(q)) {
        return [{ id: 20, name: 'WS2 Folder', metadata: {}, workspace_id: 2, auto_track_serp_creators: true }];
      }
      if (/INSERT INTO folder_competitor_items/i.test(q)) return [{ id: 88 }];
      return [];
    });

    const discRes = await listFolderCreatorsWithDiscovery(discSql, 20, { workspaceId: 2 });
    assert.match(discSql.calls.find((c) => /FROM folder_creators_serp fcs/i.test(c.sql)).sql, /LEFT JOIN competitor_profiles cp[\s\S]*workspace_watchlist ww_own/i);
    assert.equal(discRes.creators.length, 1);
    assert.equal(discRes.creators[0].competitor_id, null);

    await autoDiscoverFolderCreatorsForKeyword(discSql, 99, { workspaceId: 2 });
    assert.match(discSql.calls.find((c) => /INSERT INTO folder_competitor_items/i.test(c.sql)).sql, /ensured_profiles AS \([\s\S]*INSERT INTO competitor_profiles/i);

    const domSql = createMockSql(() => []);
    await queryDomainSerpPins(domSql, { cleanDomain: 'blog.example', isOrganicVault: false, fId: null, kId: null, wid: 2, guardQueryTimeout: () => [] });
    await queryDomainMasterPins(domSql, { cleanDomain: 'blog.example', isOrganicVault: false, fId: null, kId: null, wid: 2, guardQueryTimeout: () => [] });
    for (const call of domSql.calls) {
      for (const alias of ['velocity', 'repin_velocity', 'delta_saves_24h', 'delta_repins_24h', 'gains_7d']) {
        assert.match(call.sql, new RegExp(`END\\s+AS\\s+${alias}\\b`, 'i'), `Domain dossier must workspace-anchor ${alias}`);
      }
      assert.match(call.sql, /\bws_span\.ws_gains_7d\b/i, 'Domain dossier must project workspace-isolated ws_span.ws_gains_7d');
      assert.equal(/ump\.gains_7d::bigint\s+AS\s+gains_7d\b/i.test(call.sql), false, 'Domain dossier must NOT project raw global ump.gains_7d');
      for (const retiredGain of ['gains_5d', 'gains_10d', 'gains_15d']) {
        assert.equal(new RegExp(`\\b${retiredGain}\\b`, 'i').test(call.sql), false, `Domain dossier SQL must omit retired ${retiredGain}`);
      }
      assert.equal(/FROM\s+pins_daily_metrics\s+pdm_[cb]/i.test(call.sql), false, 'Domain dossier must omit correlated gains subqueries');
    }

    const dispSql = createMockSql((q) => (/WITH kw_workspaces/i.test(q) ? [{ owned: true, other_workspace_count: 0 }] : []));
    await getKeywordDisplacedPins(dispSql, 55, { workspaceId: 2 });
    const dispQuery = dispSql.calls.find((c) => /ksp\.is_displaced = TRUE/i.test(c.sql))?.sql || '';
    assert.match(dispQuery, /LEFT JOIN LATERAL[\s\S]*ws_gate\.needs_ws_escalation[\s\S]*pins_daily_metrics pdm/i);
    assert.match(dispQuery, /ws_vel\.daily_save_velocity/i);

    const reapSql = createMockSql((q) => {
      if (/SELECT DISTINCT cpgs\.seed_pin_id/i.test(q)) return [{ pin_id: '900000000111' }];
      if (/DELETE FROM workspaces/i.test(q)) return [{ id: 2, name: 'WS2', slug: 'ws-2' }];
      if (/FROM competitor_profiles cp/i.test(q)) return [{ id: 42 }];
      if (/FROM tracked_keywords tk/i.test(q)) return [{ id: 77 }];
      return [];
    });
    await reapOrphanedCreatorsAfterUnlink(reapSql, [42], 2);
    const lockCpIdx = reapSql.calls.findIndex((c) => /FROM competitor_profiles cp[\s\S]*FOR UPDATE/i.test(c.sql));
    const checkCpIdx = reapSql.calls.findIndex((c) => /FROM competitor_profiles cp[\s\S]*NOT EXISTS/i.test(c.sql));
    assert.ok(lockCpIdx >= 0 && checkCpIdx > lockCpIdx, 'reapOrphanedCreatorsAfterUnlink must lock FOR UPDATE before NOT EXISTS');
    await reapOrphanedKeywordsAfterUnlink(reapSql, [77], 2);
    assert.ok(reapSql.calls.some((c) => /FROM tracked_keywords tk[\s\S]*FOR UPDATE/i.test(c.sql)));
    await deleteWorkspaceWithOrphanReap(reapSql, 2);
    assert.ok(reapSql.calls.some((c) => /FROM cluster_seeds[\s\S]*FOR UPDATE/i.test(c.sql)));
  });
});

describe('24. Stage 1 — P1-1.1g/h/i Barriers & Workspace-Scoped Cache Invalidation', () => {
  it('runs Modes A/B/C with zero DB phase1a_runs barrier polling after the two-job phase1a-serp -> phase1b-velocity split', async () => {
    const prevRunId = process.env.CRAWL_RUN_ID;
    process.env.CRAWL_RUN_ID = 'run_ws1_tok';
    try {
      const barrierSql = createMockSql((q) => {
        if (/FROM keyword_folders/i.test(q)) return [{ id: 20, name: 'Camp', workspace_id: 2, metadata: {}, serp_crawl_enabled: true, velocity_tracking_enabled: false }];
        if (/FROM tracked_keywords tk/i.test(q)) return [{ id: 10, keyword: 'matcha', category: 'Food' }];
        if (/linked_count/i.test(q)) return [{ linked_count: 1, total_linked_count: 1, has_active_serp: true, has_active_velocity: false }];
        return [];
      });

      await runGlobalKeywordSweepMode({
        sql: barrierSql,
        cfg: { workerIndex: 1, workerTotal: 2, hasExplicitKeywordIdsEnv: true, keywordIdsInput: [], serpKeywordIdsInput: [], hasExplicitAllSerpKeywordIdsEnv: true, allSerpKeywordIdsInput: [10], hasExplicitAllKeywordIdsEnv: true, allKeywordIdsInput: [], velocityKeywordIdsInput: [], scopedKeywordsEnv: true, rawTargetKeyword: 'matcha', targetKeyword: 'matcha', workspaceIdInput: 1, enableSerpHarvest: false, crawlScope: 'all_pins', explicitMaxSerpPins: null, maxCatalogInspect: 0, cookie: '', stepSummaryPath: null }
      });
      await runSingleKeywordPartitionMode({
        sql: barrierSql,
        cfg: { workerIndex: 1, workerTotal: 2, targetKeyword: 'matcha', keywordIdInput: 10, hasExplicitKeywordIdsEnv: true, keywordIdsInput: [10], serpKeywordIdsInput: [], workspaceIdInput: 1, enableSerpHarvest: false, crawlScope: 'all_pins', explicitMaxSerpPins: null, maxCatalogInspect: 0, cookie: '', stepSummaryPath: null, hasExplicitAllKeywordIdsEnv: true, allKeywordIdsInput: [], velocityKeywordIdsInput: [] }
      });
      await runFolderPinPartitionMode({
        sql: barrierSql,
        cfg: { workerIndex: 1, workerTotal: 2, folderIdInput: 20, workspaceIdInput: 2, keywordIdsInput: [], allSerpKeywordIdsInput: [10], allKeywordIdsInput: [], rawTargetKeyword: '', scopedKeywordsEnv: false, enableSerpHarvest: false, crawlScope: 'all_pins', explicitMaxSerpPins: null, maxCatalogInspect: 0, cookie: '', stepSummaryPath: null }
      });

      const phase1aPolls = barrierSql.calls.filter((c) => /metadata->'phase1a_runs'|phase1a_runs/i.test(c.sql));
      assert.equal(phase1aPolls.length, 0, 'Two-job phase1a-serp -> phase1b-velocity split removes legacy phase1a_runs barrier polling across Modes A/B/C');
    } finally {
      if (prevRunId === undefined) delete process.env.CRAWL_RUN_ID;
      else process.env.CRAWL_RUN_ID = prevRunId;
    }
  });

  it('stamps terminal unlinked barrier on shared creator dead unlink and exits peer workers immediately without Phase 1B/2', async () => {
    const stampedStatuses = [];
    const w0Sql = createMockSql((q, vals) => {
      if (/FROM competitor_profiles/i.test(q) && /SELECT id, username/i.test(q)) return [{ id: 55, username: 'shared_dead' }];
      if (/UPDATE competitor_profiles/i.test(q) && /phase1_runs/i.test(q)) {
        for (const v of vals) {
          const obj = unwrapJsonbVal(v);
          if (obj?.tok_unlink_1?.status) stampedStatuses.push(obj.tok_unlink_1.status);
        }
      }
      return [];
    });
    let boardsCrawled = 0;
    await runSingleAccountSwarm(
      w0Sql,
      { targetAccountInput: 'shared_dead', workspaceIdInput: 2, workerIndex: 0, workerTotal: 4, env: { CRAWL_RUN_ID: 'tok_unlink_1' } },
      {
        syncCompetitorProfileFn: async () => ({ pruned: true, deleted: false, unlinked_only: true, monthly_reach: 0, profile_views: 0 }),
        syncCompetitorBoardsFn: async () => { boardsCrawled++; }
      }
    );
    assert.deepEqual(stampedStatuses, ['crawling_phase1', 'unlinked']);
    assert.equal(boardsCrawled, 0);

    let worker1Phase1BQueries = 0;
    const w1Sql = createMockSql((q) => {
      if (/SELECT id, username/i.test(q)) return [{ id: 55, username: 'shared_dead' }];
      if (/phase1_runs/i.test(q)) return [{ id: 55, status: 'unlinked' }];
      if (/FROM competitor_boards/i.test(q) || /FROM competitor_board_pins/i.test(q)) worker1Phase1BQueries++;
      return [];
    });
    await runSingleAccountSwarm(
      w1Sql,
      { targetAccountInput: 'shared_dead', workspaceIdInput: 2, workerIndex: 1, workerTotal: 4, env: { CRAWL_RUN_ID: 'tok_unlink_1', GITHUB_ACTIONS: 'true' } },
      { syncCompetitorBoardPinsFn: async () => { boardsCrawled++; } }
    );
    assert.equal(worker1Phase1BQueries, 0);
    assert.equal(boardsCrawled, 0);
  });

  it('evicts only deleted workspace caches on DELETE /api/workspaces/:id while preserving sibling WS1 caches', async () => {
    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/FROM workspaces\s+WHERE id =/i.test(q)) return [{ id: 2, name: 'WS2', slug: 'ws-2', is_default: false }];
      if (/DELETE FROM workspaces/i.test(q)) return [{ id: 2, name: 'WS2', slug: 'ws-2' }];
      return [];
    });
    const app = await createPooledTestApp({ sql });
    try {
      crossoverCache.set(buildFolderCacheKey(10, 1), { ws: 1 });
      crossoverCache.set(buildFolderCacheKey(20, 2), { ws: 2 });
      pulseMemoryCache.set('ws:1:pulse:all:24h', { ws: 1 });
      pulseMemoryCache.set('ws:2:pulse:all:24h', { ws: 2 });
      let ws1EdgeFetches = 0;
      let ws2EdgeFetches = 0;
      await getCachedOrFetch('ws:1:domains:leaderboard', async () => ({ success: true, n: ++ws1EdgeFetches }), 60000);
      await getCachedOrFetch('ws:2:domains:leaderboard', async () => ({ success: true, n: ++ws2EdgeFetches }), 60000);

      const delRes = await app.inject({ method: 'DELETE', url: '/api/workspaces/2', headers: WS_HEADERS(1) });
      assert.equal(delRes.statusCode, 200);
      assert.ok(crossoverCache.get(buildFolderCacheKey(10, 1)));
      assert.equal(crossoverCache.get(buildFolderCacheKey(20, 2)), undefined);
      assert.ok(pulseMemoryCache.get('ws:1:pulse:all:24h'));
      assert.equal(pulseMemoryCache.get('ws:2:pulse:all:24h'), undefined);

      await getCachedOrFetch('ws:1:domains:leaderboard', async () => ({ success: true, n: ++ws1EdgeFetches }), 60000);
      await getCachedOrFetch('ws:2:domains:leaderboard', async () => ({ success: true, n: ++ws2EdgeFetches }), 60000);
      assert.equal(ws1EdgeFetches, 1, 'WS1 edge cache entry must survive WS2 delete');
      assert.equal(ws2EdgeFetches, 2, 'WS2 edge cache entry must be evicted on WS2 delete');
    } finally {
      await app.close();
    }
  });
});

describe('24. Stage 1 — P2-1.1a/b, P2-1.2b (Domains) & P2-1.2c (Folders Read SQL)', () => {
  it('enforces deterministic batch upsert ordering, NOW() on 14d reuse, atomic cluster_seeds reap, accurate OFFSET>=total domains pagination, and CTE workspace pushdown', async () => {
    const sortSql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/FROM keyword_folders/i.test(q)) return [{ id: 20, workspace_id: 2, name: 'WS2' }];
      if (/WITH kw_workspaces/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/SELECT DISTINCT kfi\.keyword_id[\s\S]*kfi\.keyword_id = ANY/i.test(q)) {
        const ids = Array.isArray(vals[1]) ? vals[1] : [];
        return ids.map((keyword_id) => ({ keyword_id }));
      }
      if (/INSERT INTO workspace_keywords/i.test(q)) return [{ id: 1, is_active: true }, { id: 5, is_active: true }];
      return [];
    });
    await ignoreAndRemoveSerpPin(sortSql, { workspaceId: 2, pairs: [{ keyword_id: 9, pin_id: '200000000002' }, { keyword_id: 3, pin_id: '100000000001' }] });
    assert.match(sortSql.calls.find((c) => /INSERT INTO keyword_ignored_pins/i.test(c.sql)).sql, /ORDER BY x\.keyword_id ASC, x\.pin_id ASC/i);

    await batchAddKeywordsToFolder(sortSql, 20, [9, 2, 5, 2], { workspaceId: 2 });
    const kfiInsert = sortSql.calls.find((c) => /INSERT INTO keyword_folder_items/i.test(c.sql));
    assert.deepEqual(kfiInsert.values[2], [2, 5, 9]);
    assert.match(kfiInsert.sql, /ORDER BY k_id ASC/i);

    const app = await createPooledTestApp({ sql: sortSql });
    try {
      const stRes = await app.inject({ method: 'POST', url: '/api/keywords/status', headers: WS_HEADERS(2), payload: JSON.stringify({ ids: [8, 1, 5], is_active: true }) });
      assert.equal(stRes.statusCode, 200);
      const wkInsert = sortSql.calls.find((c) => /INSERT INTO workspace_keywords/i.test(c.sql));
      assert.deepEqual(wkInsert.values[2], [1, 5, 8]);
      assert.match(wkInsert.sql, /ORDER BY kid ASC/i);
    } finally {
      await app.close();
    }

    const reuseSql = createMockSql((q) => {
      if (/WITH seed_history AS/i.test(q)) return [{ pin_id: '900000000555', last_crawled_at: '2026-12-01T00:00:00.000Z' }];
      if (/FROM candidate_graph_nodes cgn/i.test(q)) return [{ seed_pin_id: '900000000555', candidate_pin_id: '900000000777', repins: 200 }];
      if (/FROM keyword_folders/i.test(q)) return [{ id: 20, workspace_id: 2, name: 'WS2' }];
      if (/DELETE FROM campaign_pin_graph_seeds/i.test(q)) return [{ seed_pin_id: '900000000555' }];
      if (/DELETE FROM cluster_seeds/i.test(q)) return [{ pin_id: '900000000555' }];
      return [];
    });
    await planSeedDedupAndReuse(reuseSql, { workspaceId: 2, folderId: 20, seedPins: ['900000000555'], rules: { min_repins: 100 }, linkReusedToCampaign: true });
    assert.match(reuseSql.calls.find((c) => /INSERT INTO campaign_pin_graph_seeds/i.test(c.sql)).sql, /last_crawled_at = NOW\(\)/i);

    const callsBeforeEval = reuseSql.calls.length;
    await evaluateSeedDedupBeforeCrawl(reuseSql, {
      pin_id: '900000000555', workspace_id: 2,
      campaign_links: [{ folder_id: 20, workspace_id: 2, pin_id: '900000000555', pin_graph_rules: { min_repins: 100 } }]
    });
    const evalUpsert = reuseSql.calls.slice(callsBeforeEval).find((c) => /INSERT INTO campaign_pin_graph_seeds/i.test(c.sql));
    assert.ok(evalUpsert, 'V6: evaluateSeedDedupBeforeCrawl must unconditionally link & stamp NOW() on reused campaign seed');
    assert.match(evalUpsert.sql, /last_crawled_at = NOW\(\)[\s\S]*WHERE campaign_pin_graph_seeds\.workspace_id = \$\d+/i);

    const remRes = await removeCampaignPinGraphSeed(reuseSql, { folderId: 20, workspaceId: 2, pinId: '900000000555' });
    assert.equal(remRes.removed, 1);
    assert.equal(remRes.reaped_cluster_seed, true);
    assert.ok(reuseSql.calls.some((c) => /SELECT pin_id FROM cluster_seeds WHERE pin_id = \$1 FOR UPDATE/i.test(c.sql)));

    const writerSql = createMockSql(() => [{ pin_id: '900000000555', label: 'WS2', is_competitor: false, last_crawled_at: null }]);
    await bulkCreateClusterSeedsService(writerSql, [{ pin_id: '900000000555', label: 'WS2' }], { workspaceId: 2, folderId: 20 });
    assert.match(writerSql.calls[0].sql, /WHERE NOT EXISTS[\s\S]*cpgs\.status = 'crawled'/i);

    const tailSql = buildModularFilterAndSortSql({ sourceCteName: 'enriched', limit: 10, offset: 50 }).strings.join('?');
    assert.match(tailSql, /modular_stats AS/i);
    assert.match(tailSql, /visibility_score DESC, total_saves DESC, domain ASC/i);
    const outOfRange = formatDomainsLeaderboardResponse([{
      domain: null, total_filtered_domains: '12', global_top10_slots: '20', top5_global_slots: '10',
      baby_giants_count: '3', global_avg_multiplier: '2.5'
    }], { page: 6, limit: 10 });
    assert.deepEqual(outOfRange.domains, []);
    assert.equal(outOfRange.total, 12);
    assert.equal(outOfRange.total_pages, 2);
    assert.equal(outOfRange.overview.baby_giants_count, 3);
    assert.equal(outOfRange.overview.multi_account_count, undefined);

    const fReadSql = createMockSql(() => [{ id: 7, name: 'WS2 Folder', keyword_count: 3, pin_count: 14 }]);
    const foldersOut = await queryFoldersListWithCounts(fReadSql, { projectId: 1, wid: 2 });
    const fQuery = fReadSql.calls[0].sql;
    assert.equal(foldersOut.length, 1);
    assert.equal(foldersOut[0].id, 7);
    assert.match(fQuery, /WITH\s+scoped_folders\s+AS\s*\([\s\S]*WHERE\s+(?:f_sf\.)?project_id\s*=\s*\$1\s+AND\s+(?:f_sf\.)?workspace_id\s*=\s*\$2/i);
    assert.deepEqual(fReadSql.calls[0].values.slice(0, 2), [1, 2]);
  });
});
