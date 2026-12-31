/**
 * tests/112-v6-wave2-track-c-fleet-retention.test.mjs
 *
 * Wave 2 Track C Offline Behavioral Suite (<= 490 NL, 0 node:fs, 0 public IPv4 dials):
 *  1. P0-3: Uniform [5, 50] serp_top_n ceiling & <= 2 SERP pages across settings, folders, fetch, sync route, and crawler
 *  2. P0-8: runSettledFatalSafe & fatal PG SQLSTATE (22* / 23* / 42*) propagation across all 5 fleet modules + seed-deep-dispatch
 *  3. P0-5/P0-6: Option B+ campaign_dismissed_pins-only exclusion, 0 cross-campaign seed minting, FORCE_RECRAWL & finalize guards
 *  4. P0-7: parseOptionalPositiveInt, fail-closed targeted sweeps, newborn schedule gate & <= 20 matrix cap, is_paused = TRUE exclusion
 *  5. R2-5 / R2-S1-P1-04: Retention pruner fatal PG propagation, batch-nullify ordering before newborn_runs delete, WS Day-1 anchor SQL
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { clampSerpQuota, resolveEffectiveSerpQuota } from '../src/modules/keywords/settings.mjs';
import { sanitizeFolderMetadataPatch } from '../src/modules/keywords/folders-crud-helpers.mjs';
import { fetchSerpSearchPages } from '../src/modules/keywords/serp-crawler-fetch.mjs';
import { resolveClampedDirectCrawlPages, resolveClampedSerpMaxPins } from '../src/routes/keywords-sync-helpers.mjs';
import { planSeedDedupAndReuse } from '../src/modules/related-pins/rule-evaluator.mjs';
import { launchManualRelatedSeedDeep } from '../src/modules/related-pins/seed-deep-dispatch.mjs';
import { probeCreatorsDue } from '../src/modules/fanout/fanout-due-probes.mjs';
import { parseOptionalPositiveInt } from '../scripts/lib/fleet-matrix.mjs';
import { runSettledFatalSafe } from '../scripts/lib/fleet-runner.mjs';
import { readWorkerRuntimeConfig } from '../scripts/keyword-velocity-crawler.mjs';
import { runGlobalKeywordSweepMode } from '../scripts/lib/keyword-velocity-mode-a.mjs';
import { runStage1ExpansionSlice } from '../scripts/lib/keyword-fleet-expansion.mjs';
import { runPhase1ASerpBatch } from '../scripts/lib/keyword-velocity-pools.mjs';
import {
  parseCliArgsForTest as parseCreatorMetricsArgs,
  runWorkerForTest as runCreatorMetricsWorker
} from '../scripts/creator-profile-metrics.mjs';
import {
  collectDueCreatorMetricsUsernames,
  loadDueCreatorMetricsTargets
} from '../scripts/lib/creator-profile-metrics-queries.mjs';
import { parseWorkerRuntimeEnv } from '../scripts/creator-velocity-crawler.mjs';
import { runPhase1ABatchPulse } from '../scripts/lib/creator-velocity-phase1a.mjs';
import {
  resolveAssignedAccountIds,
  runMultiAccountBatchWorker
} from '../scripts/lib/creator-velocity-worker-slices.mjs';
import { parseNewbornFleetArgs } from '../scripts/newborn-fleet.mjs';
import {
  resolveActiveWorkspaceIds,
  runNewbornFleetDispatch
} from '../scripts/lib/newborn-fleet-dispatch.mjs';
import {
  markCampaignPinGraphSeedStatus,
  recordCampaignRelatedPins
} from '../scripts/lib/cluster-intel-campaign.mjs';
import {
  finalizeCrawledSeedStaging,
  finalizeRelatedSeedStatuses
} from '../scripts/lib/cluster-intel-staging.mjs';
import { runClusterIntelligenceMain } from '../scripts/lib/cluster-intel-runner.mjs';
import { runTelemetryRetentionPruner } from '../src/modules/system/retention-pruner.mjs';
import {
  TWO_WORKSPACES_FIXTURE,
  createMockSql,
  makeTestApp,
  makeWsHeaders,
  okJson,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';

function makePgFatalErr(code, msg = 'simulated fatal pg error') {
  const err = new Error(msg);
  err.code = code;
  err.sqlState = code;
  return err;
}

function withEnv(overrides, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = String(v);
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe('112.1 P0-3 Uniform [5, 50] serp_top_n Ceiling & <= 2 Pages', () => {
  it('clamps settings, folder metadata, crawler env, fetchSerpSearchPages, and /api/keywords/sync to [5, 50] and <= 2 pages', async () => {
    assert.deepEqual([clampSerpQuota(200), clampSerpQuota(1), clampSerpQuota(35)], [50, 5, 35]);
    assert.equal(resolveEffectiveSerpQuota({ explicitMaxPins: 500 }), 50);
    assert.equal(resolveEffectiveSerpQuota({ keywordPagesLimit: 10 }), 50);
    assert.deepEqual(sanitizeFolderMetadataPatch({ max_serp_pins: 250 }), {});
    assert.deepEqual(sanitizeFolderMetadataPatch({ max_serp_pins: 2 }), {});
    assert.deepEqual([resolveClampedDirectCrawlPages(40), resolveClampedDirectCrawlPages(1), resolveClampedDirectCrawlPages(undefined)], [2, 1, undefined]);
    assert.deepEqual([resolveClampedSerpMaxPins([null, 300]), resolveClampedSerpMaxPins([2]), resolveClampedSerpMaxPins([null, ''])], [50, 5, null]);

    withEnv({ MAX_SERP_PINS: '250', WORKSPACE_ID: '1' }, () => {
      assert.equal(readWorkerRuntimeConfig().explicitMaxSerpPins, 50);
    });
    withEnv({ MAX_SERP_PINS: '2', WORKSPACE_ID: '1' }, () => {
      assert.equal(readWorkerRuntimeConfig().explicitMaxSerpPins, 5);
    });

    const mkSerpPage = (start, count, bm) => ({
      resource_response: {
        bookmark: bm,
        data: {
          results: Array.from({ length: count }, (_, i) => ({
            type: 'pin',
            id: String(100000000000 + start + i),
            title: `Pin ${start + i}`,
            images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/cc/${String(start + i).padStart(32, 'a')}.jpg` } }
          }))
        }
      }
    });

    let calls25 = 0;
    const res25 = await withMockedGlobalFetch(
      async () => okJson(mkSerpPage(++calls25 * 100, 25, `bm_${calls25}`)),
      () => fetchSerpSearchPages({ query: 'minimalist lamp', targetCount: 25, maxPages: 8, mode: 'guest', rawCookie: '' })
    );
    assert.equal(calls25, 1, 'targetCount <= 25 with 25 organic pins must stop after 1 page');
    assert.equal(res25.organicPinsCollected, 25);

    let callsAdStarved = 0;
    const resAdStarved = await withMockedGlobalFetch(
      async () => {
        const p = ++callsAdStarved;
        const results = [
          ...Array.from({ length: 10 }, (_, i) => ({ type: 'pin', id: String(200000000000 + p * 100 + i), title: `O${p}-${i}` })),
          ...Array.from({ length: 15 }, (_, i) => ({ type: 'pin', id: String(300000000000 + p * 100 + i), is_promoted: true, title: `A${p}-${i}` }))
        ];
        return okJson({ resource_response: { bookmark: `bm_ad_${p}`, data: { results } } });
      },
      () => fetchSerpSearchPages({ query: 'minimalist lamp', targetCount: 25, mode: 'guest', rawCookie: '', skipTopEnrich: true })
    );
    assert.deepEqual([callsAdStarved, resAdStarved.organicPinsCollected >= 25], [3, true], 'ad-starved Page 1 must top up across 3 pages');

    let calls200 = 0;
    const res200 = await withMockedGlobalFetch(
      async () => okJson(mkSerpPage(++calls200 * 100, 25, `bm_${calls200}`)),
      () => fetchSerpSearchPages({ query: 'minimalist lamp', targetCount: 200, maxPages: 12, mode: 'guest', rawCookie: '' })
    );
    assert.equal(calls200, 2, 'targetCount > 25 with 25 organic/page stops at 2 pages (50 organic cap)');
    assert.equal(res200.organicPinsCollected, 50, 'pins harvested must cap at 50');

    const dispatched = [];
    const syncSql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, execution_mode: 'fleet', default_serp_top_n: 25 }];
      if (/FROM tracked_keywords tk/i.test(q)) return [{ id: 11, keyword: 'linen curtain', target_pin_count: 150 }];
      if (/FROM workspace_keywords/i.test(q)) return [{ keyword_id: 11 }];
      return [];
    });
    const app = makeTestApp({ sql: syncSql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'org/repo' } });
    try {
      await withMockedGlobalFetch(async (_url, init) => {
        dispatched.push(JSON.parse(String(init?.body || '{}')).inputs);
        return new Response(null, { status: 204 });
      }, async () => {
        const rBatch = await app.inject({
          method: 'POST', url: '/api/keywords/sync', headers: makeWsHeaders(1),
          payload: JSON.stringify({ keyword_ids: [11], max_serp_pins: 400 })
        });
        assert.equal(rBatch.statusCode, 202);
        const rSingle = await app.inject({
          method: 'POST', url: '/api/keywords/sync', headers: makeWsHeaders(1),
          payload: JSON.stringify({ keyword_id: 11, max_serp_pins: 2 })
        });
        assert.equal(rSingle.statusCode, 202);
      });
    } finally {
      await app.close();
    }
    assert.deepEqual(dispatched.map((d) => d.max_serp_pins), ['50', '5']);
  });
});

describe('112.2 P0-8 runSettledFatalSafe & Fatal PG SQLSTATE Propagation', () => {
  it('propagates 22*/23*/42* PG errors across runSettledFatalSafe, all 5 fleet modules, and seed-deep-dispatch', async () => {
    const okSettled = await runSettledFatalSafe([Promise.resolve(1), Promise.reject(new Error('transient timeout'))]);
    assert.equal(okSettled[0].status, 'fulfilled');
    assert.equal(okSettled[1].status, 'rejected');

    await assert.rejects(
      () => runSettledFatalSafe([Promise.resolve('ok'), Promise.reject(makePgFatalErr('22P02', 'invalid input syntax'))]),
      (e) => e?.code === '22P02' && e?.sqlState === '22P02'
    );

    // 1. creator-profile-metrics.mjs
    const cpmSql = createMockSql((q) => {
      if (/FROM valid_handles vh/i.test(q)) return [{ id: 10, username: 'alpha_creator', monthly_reach: 100 }];
      if (/FROM competitor_history_snapshots/i.test(q)) return [];
      return [];
    });
    await assert.rejects(
      () => runCreatorMetricsWorker(cpmSql, { mode: 'due_only', workspaceId: 1, folderId: null, forceRefresh: false, workerIndex: 0, workerTotal: 1, concurrency: 2 }, {
        skipJitter: true,
        fetchUserResourceFn: async () => { throw makePgFatalErr('42703', 'undefined column'); }
      }),
      (e) => e?.code === '42703'
    );

    // 2. creator-velocity-phase1a.mjs
    await assert.rejects(
      () => runPhase1ABatchPulse(createMockSql(() => []), [{ id: 21, username: 'beta_creator' }], {
        skipJitter: true, syncBoardsMetadata: false,
        fetchUserResourceFn: async () => { throw makePgFatalErr('42P01', 'undefined table'); }
      }),
      (e) => e?.code === '42P01'
    );

    // 3. creator-velocity-worker-slices.mjs
    await assert.rejects(
      () => runMultiAccountBatchWorker(createMockSql(() => []), [{ id: 31, username: 'gamma_creator' }], {
        crawlMode: 'sharded_boards', workerIndex: 0, workerTotal: 1
      }, {
        syncCompetitorProfileFn: async () => { throw makePgFatalErr('23505', 'unique violation'); },
        syncCompetitorBoardsFn: async () => {},
        syncCompetitorPinsFn: async () => ({}),
        syncCompetitorBoardPinsFn: async () => ({ ok: true })
      }),
      (e) => e?.code === '23505'
    );

    // 4. keyword-fleet-expansion.mjs
    const expSql = createMockSql((q) => {
      if (/INSERT INTO keyword_expansions/i.test(q)) throw makePgFatalErr('22P02', 'bad uuid');
      return [];
    });
    await assert.rejects(
      () => withMockedGlobalFetch(
        async () => okJson({ resource_response: { data: { items: [{ query: 'terracotta mug' }] } } }),
        () => runStage1ExpansionSlice(expSql, { expansionKeywords: [{ id: 5, keyword: 'terracotta' }], workspaceId: 1 })
      ),
      (e) => e?.code === '22P02'
    );

    // 5. keyword-velocity-pools.mjs (runPhase1ASerpBatch fatal SQL propagation; zero barrier token writes)
    const poolSql = createMockSql((q) => {
      if (/FROM keyword_folder_items/i.test(q)) throw makePgFatalErr('42703', 'missing column');
      return [];
    });
    await assert.rejects(
      () => runPhase1ASerpBatch(poolSql, [77], { runToken: 'tok_1', explicitWorkspaceId: 1 }),
      (e) => e?.code === '42703' && e?.sqlState === '42703'
    );

    // 6. seed-deep-dispatch.mjs rollback fatal PG error rethrow
    const rbSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 15, workspace_id: 2, name: 'Camp', metadata: {} }];
      if (/FROM visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00Z' }];
      if (/INSERT INTO cluster_seeds/i.test(q)) return [{ pin_id: '100000000031' }];
      if (/FROM campaign_pin_graph_seeds/i.test(q) && /SELECT/i.test(q)) return [{ seed_pin_id: '100000000031', status: 'failed' }];
      if (/UPDATE campaign_pin_graph_seeds[\s\S]*SET status\s*=\s*'failed'/i.test(q)) throw makePgFatalErr('42703', 'bad col');
      return [];
    });
    await assert.rejects(
      () => withMockedGlobalFetch(
        async () => new Response('Bad Gateway', { status: 502 }),
        () => launchManualRelatedSeedDeep(rbSql, { workspaceId: 2, folderId: 15, pinIds: ['100000000031'], env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'org/repo' } })
      ),
      (e) => e?.code === '42703'
    );
  });
});

describe('112.3 P0-5/P0-6 Option B+ Related Pins Hardening', () => {
  it('filters strictly via campaign_dismissed_pins, mints 0 cross-campaign seeds, forwards FORCE_RECRAWL, and guards finalize', async () => {
    const evalSql = createMockSql((q) => {
      if (/WITH seed_history AS/i.test(q)) return [{ pin_id: '100000000001', last_crawled_at: '2026-12-10T00:00:00Z' }];
      if (/FROM candidate_graph_nodes/i.test(q)) return [{ seed_pin_id: '100000000001', candidate_pin_id: '200000000001', saves: 500, repins: 50, pin_created_at: '2026-12-05T00:00:00Z' }];
      if (/FROM campaign_dismissed_pins/i.test(q)) return [{ pin_id: '200000000001' }];
      return [];
    });
    const plan = await planSeedDedupAndReuse(evalSql, {
      workspaceId: 1, folderId: 9, seedPins: ['100000000001'],
      rules: { min_saves: 10, min_repins: 10, max_pin_age_days: 365 }, nowMs: Date.parse('2026-12-15T00:00:00Z')
    });
    assert.equal(plan.linked_campaign_count, 0);
    const evalDismissSql = evalSql.calls.find((c) => /FROM campaign_dismissed_pins/i.test(c.sql));
    assert.ok(evalDismissSql, 'rule-evaluator must query campaign_dismissed_pins');
    assert.equal(/workspace_newborn_pins|campaign_tracked_pins[\s\S]*is_active\s*=\s*FALSE/i.test(evalDismissSql.sql), false);

    const campSql = createMockSql((q) => (/FROM campaign_dismissed_pins/i.test(q) ? [{ pin_id: '200000000002' }] : []));
    const campRes = await recordCampaignRelatedPins(campSql, {
      folderId: 9, workspaceId: 1, seedPinId: '100000000001',
      candidates: [{ candidate_pin_id: '200000000002', saves: 500, repins: 50, pin_created_at: new Date().toISOString() }],
      rules: { min_saves: 10, min_repins: 10, max_pin_age_days: 365 }
    });
    assert.equal(campRes.tracked, 0);
    const campDismissSql = campSql.calls.find((c) => /FROM campaign_dismissed_pins/i.test(c.sql));
    assert.ok(campDismissSql && !/workspace_newborn_pins|campaign_tracked_pins[\s\S]*is_active\s*=\s*FALSE/i.test(campDismissSql.sql));

    // Zero cross-campaign seed minting on standalone & watchlist_all launches + standalone staging
    const standaloneSql = createMockSql((q, vals) => {
      if (/FROM visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00Z' }];
      if (/FROM workspace_watchlist/i.test(q)) return [{ entity_key: '100000000052' }];
      if (/INSERT INTO cluster_seeds/i.test(q)) return (vals.find((v) => Array.isArray(v)) || ['100000000051']).map((pin_id) => ({ pin_id }));
      return [];
    });
    await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
      await launchManualRelatedSeedDeep(standaloneSql, { workspaceId: 1, folderId: null, pinIds: ['100000000051'], env: { GITHUB_TOKEN: 'ghp_t', GITHUB_REPOSITORY: 'o/r' } });
      await launchManualRelatedSeedDeep(standaloneSql, { workspaceId: 1, folderId: null, scope: 'watchlist_all', env: { GITHUB_TOKEN: 'ghp_t', GITHUB_REPOSITORY: 'o/r' } });
    });
    await finalizeCrawledSeedStaging(standaloneSql, {
      seed: { pin_id: '100000000051', workspace_id: 1 },
      crawlRes: { totalCandidates: 0, candidates: [], aborted: false, authFailed: false, rateLimited: false, failed: false },
      activeLinks: []
    });
    assert.equal(standaloneSql.calls.some((c) => /INSERT INTO campaign_pin_graph_seeds|UPDATE campaign_pin_graph_seeds/i.test(c.sql)), false);

    // Finalize guard: never stamps failed/un-crawled seeds
    const finSql = createMockSql((q) => {
      if (/SELECT cs\.pin_id FROM cluster_seeds/i.test(q)) return [{ pin_id: '100000000062' }];
      if (/FROM campaign_pin_graph_seeds cpgs[\s\S]*status = 'failed'/i.test(q)) return [{ workspace_id: 1, folder_id: 4, seed_pin_id: '100000000062' }];
      return [];
    });
    let markedCrawled = 0;
    await finalizeRelatedSeedStatuses(finSql, {
      seeds: [
        { pin_id: '100000000061', workspace_id: 1, campaign_links: [{ workspace_id: 1, folder_id: 3, pin_id: '100000000061' }] },
        { pin_id: '100000000062', workspace_id: 1, campaign_links: [{ workspace_id: 1, folder_id: 4, pin_id: '100000000062' }] }
      ],
      runStartedAt: '2026-12-18T00:00:00Z',
      markCampaignPinGraphSeedStatus: async () => { markedCrawled++; }
    });
    assert.equal(markedCrawled, 0);
    assert.equal(finSql.calls.some((c) => /INSERT INTO cluster_seeds|UPDATE workspace_watchlist/i.test(c.sql)), false);

    const statusSql = createMockSql(() => []);
    await markCampaignPinGraphSeedStatus(statusSql, { folderId: 4, workspaceId: 1, seedPinId: '100000000062', status: 'crawled', skipFailed: true });
    assert.match(statusSql.calls[0].sql, /cpgs\.status\s*<>\s*'failed'/i);

    // plan-crawl honors FORCE_RECRAWL=true
    const planSql = createMockSql((q) => (/WHERE cs\.last_crawled_at >=/i.test(q) ? [{ pin_id: '100000000099', workspace_id: 1 }] : []));
    const planOut = await withEnv({ FORCE_RECRAWL: 'true', WORKSPACE_ID: 'all', FOLDER_ID: '', TARGET_PIN_ID: '' }, () => runClusterIntelligenceMain({
      getSql: () => planSql, sql: planSql, noRetrySql: planSql, sqlWithRetry: (fn) => fn(),
      enrichCandidatesWithPinMetrics: async () => ({}), buildTargetPinSeeds: () => [], jobMode: 'plan-crawl'
    }));
    assert.equal(planOut.seedCount, 1);
  });
});

describe('112.4 P0-7 Eliminated Silent Fleet Wideners & is_paused Exclusion', () => {
  it('validates positive IDs, fails closed on 0-item targeted sweeps, gates newborn schedule + 20-task cap, and excludes is_paused=TRUE', async () => {
    assert.deepEqual([parseOptionalPositiveInt(null), parseOptionalPositiveInt(''), parseOptionalPositiveInt('42'), parseOptionalPositiveInt(7)], [null, null, 42, 7]);
    for (const bad of ['0', 0, '-5', 'all', 'abc', true]) {
      assert.throws(() => parseOptionalPositiveInt(bad, 'FOLDER_ID'), RangeError);
    }

    withEnv({ WORKSPACE_ID: '0' }, () => assert.throws(() => readWorkerRuntimeConfig(), RangeError));
    withEnv({ FOLDER_ID: 'abc' }, () => assert.throws(() => readWorkerRuntimeConfig(), RangeError));
    withEnv({ INTAKE_BATCH_ID: 'intake_ws_2_abc_1234', WORKSPACE_ID: '' }, () => {
      const cfg = readWorkerRuntimeConfig();
      assert.equal(cfg.scopedKeywordsEnv, true);
      assert.equal(cfg.workspaceIdInput, 2);
    });
    assert.throws(() => parseCreatorMetricsArgs(['--folder-id=all'], {}), RangeError);
    assert.throws(() => parseWorkerRuntimeEnv({ ACCOUNT_ID: '0' }), RangeError);
    assert.throws(() => parseNewbornFleetArgs(['--run-id=0'], {}), RangeError);

    // Keyword Mode A fails closed on empty targeted run even with compactMatrix=true
    const kwSql = createMockSql(() => []);
    await runGlobalKeywordSweepMode({
      sql: kwSql,
      cfg: {
        workerIndex: 0, workerTotal: 4, compactMatrix: true,
        scopedKeywordsEnv: true, intakeBatchId: 'intake_ws_1_empty_0001',
        workspaceIdInput: 1, enableSerpHarvest: true, maxCatalogInspect: 0
      }
    });
    assert.equal(kwSql.calls.some((c) => /FROM tracked_keywords/i.test(c.sql)), false);

    // Creator worker slices fail closed on empty multi_account_batch & explicit empty ACCOUNT_IDS
    const crSql = createMockSql(() => [{ id: 99 }]);
    assert.deepEqual(await resolveAssignedAccountIds(crSql, { mode: 'multi_account_batch', accountIdsInput: [], allAccountIdsInput: [], targetAccountsInput: [], workerIndex: 0, workerTotal: 4 }), []);
    assert.deepEqual(await resolveAssignedAccountIds(crSql, { mode: 'creator_sweep', hasExplicitAccountIdsEnv: true, compactMatrix: false, accountIdsInput: [], allAccountIdsInput: [], workerIndex: 0, workerTotal: 4 }), []);
    assert.equal(crSql.calls.length, 0);

    // Newborn resolveActiveWorkspaceIds returns [] (never [1]), skips cleanly on 0 active workspaces, and caps WORKSPACE_ID='all' <= 20
    assert.deepEqual(await resolveActiveWorkspaceIds(createMockSql(() => []), null), []);
    const emptyWsRes = await runNewbornFleetDispatch({
      sql: createMockSql(() => []), parsedArgs: { targetMode: 'discovery', force: false, workspaceId: null, seedQueries: [], seedBoards: [], seedPinIds: [] }, env: {}
    });
    assert.deepEqual([emptyWsRes.taskCount, emptyWsRes.skipReason], [0, 'no_active_workspaces']);

    const manyWsSql = createMockSql((q) => (/SELECT id FROM workspaces/i.test(q) ? [{ id: 1 }, { id: 2 }, { id: 3 }] : []));
    const cappedRes = await runNewbornFleetDispatch({
      sql: manyWsSql,
      parsedArgs: { targetMode: 'discovery', force: true, workspaceId: null, shards: 12, seedQueries: Array.from({ length: 12 }, (_, i) => `kw ${i}`), seedBoards: [], seedPinIds: [] },
      env: { WORKSPACE_ID: 'all' }
    });
    assert.ok(cappedRes.matrixTasks.length > 0 && cappedRes.matrixTasks.length <= 20, `expected <= 20 tasks, got ${cappedRes.matrixTasks.length}`);

    // is_paused = TRUE exclusion even on forceAll=true + wctp guards
    const cpmPauseSql = createMockSql(() => []);
    await collectDueCreatorMetricsUsernames(cpmPauseSql, { workspaceId: 1, forceAll: true });
    await loadDueCreatorMetricsTargets(cpmPauseSql, { workspaceId: 1, forceAll: true });
    for (const call of cpmPauseSql.calls) {
      assert.equal(/::boolean\s*=\s*TRUE\s+OR\s+COALESCE\(ww\.is_paused/i.test(call.sql), false);
      assert.match(call.sql, /ww_w\.is_paused\s*=\s*FALSE/i);
      assert.match(call.sql, /NOT EXISTS[\s\S]*COALESCE\(ww\.is_paused,\s*FALSE\)\s*=\s*TRUE/i);
    }
    const probeSql = createMockSql(() => [{ has_due: false }]);
    await probeCreatorsDue(probeSql, { workspaceId: 1 });
    const creatorProbeQ = probeSql.calls.find((c) => /folder_competitor_items/i.test(c.sql))?.sql || '';
    assert.match(creatorProbeQ, /ww_w\.is_paused\s*=\s*FALSE/i);
    assert.match(creatorProbeQ, /COALESCE\(ww\.is_paused,\s*FALSE\)\s*=\s*TRUE/i);

    const sweepSql = createMockSql(() => []);
    await resolveAssignedAccountIds(sweepSql, { mode: 'creator_sweep', folderIdInput: null, workspaceIdInput: 1, accountIdsInput: [], allAccountIdsInput: [], workerIndex: 0, workerTotal: 1 });
    assert.match(sweepSql.calls[0].sql, /ww_w\.is_paused\s*=\s*FALSE/i);
  });
});

describe('112.5 R2-5 & Batch 2 Opt-In 3-Class Retention Pruner Hardening', () => {
  it('keeps Class B/C untouched when retention_enabled=FALSE, runs causal chains + keyset PDM when opted-in, and propagates fatal PG errors', async () => {
    // 1. Default retention_enabled = FALSE: Class A runs, 0 Class B/C deletes execute
    const offSql = createMockSql((q) => {
      if (/FROM workspace_settings[\s\S]*retention_enabled\s*=\s*TRUE/i.test(q)) return [];
      if (/DELETE FROM trends_cache/i.test(q)) return [{ ctid: '1' }];
      return [];
    });
    const offSummary = await runTelemetryRetentionPruner(offSql, { maxBatchesPerTable: 1, concurrency: 3 });
    assert.deepEqual([offSummary.trends_cache, offSummary.enabled_workspace_count, offSummary.pins_daily_metrics, offSummary.newborn_runs], [1, 0, 0, 0]);
    assert.equal(offSql.calls.some((c) => /DELETE FROM (pins_daily_metrics|keyword_serp_daily_history|keyword_popular_pins_history|newborn_runs)/i.test(c.sql)), false);

    // 2. Opt-in retention_enabled = TRUE: Class A + Class B + Class C run in strict causal order
    const order = [];
    const okSql = createMockSql((q) => {
      if (/FROM workspace_settings[\s\S]*retention_enabled\s*=\s*TRUE/i.test(q)) return [{ workspace_id: 1, retention_days: 95 }];
      if (/UPDATE workspace_newborn_pins[\s\S]*SET last_run_id = NULL/i.test(q)) { order.push('nullify_wnp'); return [{ pin_id: '1' }]; }
      if (/DELETE FROM newborn_runs/i.test(q)) { order.push('delete_nr'); return [{ id: 2 }]; }
      if (/UPDATE workspace_keywords target/i.test(q)) { order.push('prune_wk_intake'); return [{ keyword_id: 3 }]; }
      if (/UPDATE tracked_keywords target/i.test(q)) { order.push('prune_tk_intake'); return [{ id: 3 }]; }
      if (/DELETE FROM pins_daily_metrics/i.test(q)) return [{ affected_count: 1, scanned_count: 1, last_recorded_date: '2026-01-01', last_pin_id: '1' }];
      return [];
    });
    const summary = await runTelemetryRetentionPruner(okSql, { maxBatchesPerTable: 1, concurrency: 3 });
    assert.ok(order.indexOf('nullify_wnp') < order.indexOf('delete_nr'), 'causal chain A preserved under parallel pool');
    assert.ok(order.indexOf('prune_wk_intake') < order.indexOf('prune_tk_intake'), 'causal chain B preserved under parallel pool');
    assert.deepEqual([summary.enabled_workspace_count, summary.workspace_newborn_pins_last_run_nullified, summary.newborn_runs, summary.pins_daily_metrics], [1, 1, 1, 1]);

    // Reserved transaction (sql.savepoint) forces sequential concurrency=1
    let activeInTx = 0;
    let maxConcurrentInTx = 0;
    const txSql = createMockSql(async (q) => {
      activeInTx += 1;
      maxConcurrentInTx = Math.max(maxConcurrentInTx, activeInTx);
      await new Promise((r) => setTimeout(r, 2));
      activeInTx -= 1;
      return /FROM workspace_settings[\s\S]*retention_enabled\s*=\s*TRUE/i.test(q) ? [{ workspace_id: 1, retention_days: 95 }] : [];
    });
    txSql.savepoint = async (fn) => fn(txSql);
    await runTelemetryRetentionPruner(txSql, { maxBatchesPerTable: 1, concurrency: 3 });
    assert.equal(maxConcurrentInTx, 1, 'retention pruner must force concurrency=1 inside a transaction');

    const pdmCall = okSql.calls.find((c) => /DELETE FROM pins_daily_metrics/i.test(c.sql));
    assert.match(pdmCall.sql, /candidate_pdm AS MATERIALIZED/i);
    assert.match(pdmCall.sql, /ORDER BY pdm\.recorded_date ASC, pdm\.pin_id ASC/i);
    assert.match(pdmCall.sql, /BOOL_AND\(COALESCE\(ws\.retention_enabled,\s*FALSE\)\)/i);
    assert.match(pdmCall.sql, /GROUP BY ws_adm\.workspace_id/i);
    const ksguCall = okSql.calls.find((c) => /DELETE FROM keyword_serp_guest_unresolved/i.test(c.sql));
    assert.match(ksguCall.sql, /FROM \(SELECT id FROM workspaces ORDER BY id ASC\) w/i);
    assert.equal(/ws\.retention_enabled\s*=\s*TRUE/i.test(ksguCall.sql), false, 'ksgu 30d pruning is unconditional Class A');
    assert.equal(okSql.calls.filter((c) => /DELETE FROM keyword_serp_guest_unresolved/i.test(c.sql)).length, 1, 'ksgu must NOT double-delete in Class B');
    const nrCall = okSql.calls.find((c) => /DELETE FROM newborn_runs/i.test(c.sql));
    assert.match(nrCall.sql, /'partial'[\s\S]*'partial_rate_limited'/i);
    assert.ok(okSql.calls.some((c) => /DELETE FROM keyword_serp_daily_history/i.test(c.sql)));
    assert.ok(okSql.calls.some((c) => /DELETE FROM keyword_popular_pins_history/i.test(c.sql) && /MIN\(k2\.recorded_date\)[\s\S]*MAX\(k2\.recorded_date\)/i.test(c.sql)));
    assert.ok(okSql.calls.some((c) => /DELETE FROM keyword_expansions/i.test(c.sql) && /'suggested',\s*'dismissed'/i.test(c.sql)));

    const fatalTrendsSql = createMockSql((q) => { if (/DELETE FROM trends_cache/i.test(q)) throw makePgFatalErr('42P01', 'trends missing'); return []; });
    await assert.rejects(() => runTelemetryRetentionPruner(fatalTrendsSql), (e) => e?.code === '42P01');
    const fatalBatchSql = createMockSql((q) => {
      if (/FROM workspace_settings[\s\S]*retention_enabled\s*=\s*TRUE/i.test(q)) return [{ workspace_id: 1, retention_days: 95 }];
      if (/DELETE FROM pins_daily_metrics/i.test(q)) throw makePgFatalErr('22P02', 'invalid date');
      return [];
    });
    await assert.rejects(() => runTelemetryRetentionPruner(fatalBatchSql), (e) => e?.code === '22P02');
  });
});
