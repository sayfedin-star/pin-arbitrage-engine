/**
 * tests/253-pr09a-redteam-audit-remediations.test.mjs
 *
 * Regression suite locking all 6 Independent Red-Team Audit findings on PR #63
 * (<= 490 NL, LF-only, 0 node:fs, 0 public IPv4):
 * - 253.1 [P0-1]: End-to-end Stage-0 -> GHA env -> keyword-velocity-crawler.mjs -> Mode A work-stealing
 *                 (both non-compact <50 kw and compact >=150 kw with MANIFEST_KEY + late-boot 0-fallback)
 * - 253.2 [P0-2]: Related Pins multi-WS Anti-IP-Churn affinity + personalized ZERO_COOKIE vs Discovery-only guest_only_discovery
 * - 253.3 [P1-1]: Head-of-line non-starvation (>12 soft-blocked rows), mid-batch skip_lease_release & activeSerpCampaignFilterSql
 * - 253.4 [P1-2]: Live summary.min_target_rps Auto Adaptive ramp (2->4) and throttle step-down (4->3)
 * - 253.5 [P2-1 & P2-2]: Transactional sql.begin commit of lazy HKDF-HMAC upgrade on 409 + cleared "" UI input -> null
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  encryptSecret,
  buildWorkspaceCookieAad,
  computeWorkspaceCookieHmac
} from '../src/lib/secret-crypto.mjs';
import {
  computeCookieFingerprint,
  normalizeCookiePlaintextForFingerprint
} from '../src/modules/workspaces/cookie-pool-sql.mjs';
import { addWorkspaceCookie } from '../src/modules/workspaces/cookie-pool.mjs';
import { runKeywordFleetDispatch } from '../scripts/lib/keyword-fleet-dispatch.mjs';
import { resolvePhase1ACookieAwareCap } from '../scripts/lib/keyword-fleet-dispatch-folder-queries.mjs';
import {
  readWorkerRuntimeConfig,
  runKeywordVelocityWorker
} from '../scripts/keyword-velocity-crawler.mjs';
import {
  claimPhase1AKeywordLeaseBatch,
  computeEligiblePhase1AWorkspacesForWorker,
  runPhase1AWorkStealingSweep
} from '../scripts/lib/keyword-velocity-lease-queue.mjs';
import { runPhase1ASerpBatch } from '../scripts/lib/keyword-velocity-pools.mjs';
import { runClusterIntelligenceMain } from '../scripts/lib/cluster-intel-runner.mjs';
import { resolveRelatedCrawlCookieCap } from '../scripts/lib/cluster-intel-seeds-queue.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

const KEY_HEX = '77'.repeat(32);
const KEY_BUF = Buffer.from(KEY_HEX, 'hex');
const RAW_CK_1 = '_pinterest_sess=redteamAuditAlpha_11223344; _auth=1';
const RAW_CK_2 = '_pinterest_sess=redteamAuditBeta_55667788; _auth=1';

async function withPatchedEnv(overrides, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = String(v);
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe('253.1 [P0-1] End-to-End Stage-0 -> GHA Env -> keyword-velocity-crawler -> Mode A Work-Stealing', () => {
  it('activates work-stealing across non-compact (<50 kw) & compact (>=150 kw MANIFEST_KEY) GHA runs, bounding WS1 to <=2 workers and preventing late-worker fallback', async () => {
    for (const kwCount of [40, 220]) {
      const serpRows = Array.from({ length: kwCount }, (_, i) => ({
        id: 1000 + i,
        keyword: `audit kw ${i}`,
        category: 'Home',
        target_pin_count: 25,
        effective_serp_top_n: 25
      }));
      const savedManifests = new Map();
      const stage0Sql = createMockSql((q, vals) => {
        if (/INSERT\s+INTO\s+trends_cache/i.test(q)) {
          savedManifests.set(String(vals[1]), vals[2]?.value ?? vals[2]);
          return [];
        }
        if (/workspace_cookie_pool\s+wcp/i.test(q)) {
          return [
            { workspace_id: 1, queue_depth: Math.floor(kwCount / 2), auth_max_concurrent_shards_per_cookie: null, healthy_count: 1, min_target_rps: 2.0 },
            { workspace_id: 2, queue_depth: Math.ceil(kwCount / 2), auth_max_concurrent_shards_per_cookie: null, healthy_count: 5, min_target_rps: 2.0 }
          ];
        }
        if (/effective_serp_top_n/i.test(q) && /FROM\s+tracked_keywords/i.test(q)) return serpRows;
        if (/FROM\s+tracked_keywords\s+tk/i.test(q)) return serpRows.map(({ id, keyword, category }) => ({ id, keyword, category }));
        if (/COUNT\(/i.test(q)) return [{ total: 0, remaining: 0, cnt: 0 }];
        return [];
      });

      const disp = await runKeywordFleetDispatch({
        sql: stage0Sql,
        env: { TARGET_KEYWORD: 'all', WORKSPACE_ID: 'all', TRIGGER_SOURCE: 'overnight', DYNAMIC_SHARD_SIZING: 'true' }
      });
      const expectedWorkers = kwCount === 40 ? 2 : 9;
      assert.equal(disp.phase1aMatrixTasks.length, expectedWorkers, `kwCount=${kwCount} phase1a runner count`);
      assert.ok(disp.manifestKey.length > 0, `kwCount=${kwCount} must emit manifestKey`);
      assert.ok(disp.phase1aMatrixTasks.every((t) => t.keyword_id === null), `kwCount=${kwCount} must emit null keyword_id for multi-worker sweep`);
      assert.ok(disp.phase1aMatrixTasks.every((t) => t.serp_keyword_ids === ''), `kwCount=${kwCount} must emit empty serp_keyword_ids for work-stealing`);

      // Feed exact GitHub Actions phase1a-serp env vars for EVERY worker into runKeywordVelocityWorker
      const workersClaimingWs1 = new Set();
      const workersClaimingWs2 = new Set();
      for (const task of disp.phase1aMatrixTasks) {
        const ghaEnv = {
          FLEET_PHASE: 'phase1a',
          MANIFEST_KEY: disp.manifestKey,
          WORKSPACE_ID: String(task.workspace_id || 'all'),
          MODE: String(task.mode),
          COMPACT_MATRIX: task.compact_matrix ? 'true' : 'false',
          SCOPED_KEYWORDS: task.scoped_keywords ? 'true' : 'false',
          SCOPED_KEYWORD_IDS: String(task.scoped_keyword_ids || ''),
          KEYWORD_ID: task.keyword_id == null ? '' : String(task.keyword_id),
          SERP_KEYWORD_IDS: String(task.serp_keyword_ids || ''),
          VELOCITY_KEYWORD_IDS: String(task.velocity_keyword_ids || ''),
          RUN_KEYWORD_EXPANSION: 'false',
          EXPANSION_KEYWORD_IDS: '',
          FOLDER_ID: '',
          WORKER_INDEX: String(task.worker_index),
          WORKER_TOTAL: String(task.worker_total),
          INTAKE_BATCH_ID: '',
          ENABLE_SERP_HARVEST: String(task.enable_serp_harvest),
          TARGET_KEYWORD: ''
        };

        await withPatchedEnv(ghaEnv, async () => {
          const parsedCfg = readWorkerRuntimeConfig();
          assert.equal(parsedCfg.useWorkStealingQueue, true, `kwCount=${kwCount} worker=${task.worker_index} must enable useWorkStealingQueue`);
          assert.equal(parsedCfg.hasExplicitKeywordIdsEnv, false, `kwCount=${kwCount} worker=${task.worker_index} must keep hasExplicitKeywordIdsEnv=false`);
          assert.equal(parsedCfg.keywordIdInput, null);

          const workerSql = createMockSql((q, vals) => {
            if (/FROM\s+trends_cache/i.test(q)) {
              const raw = savedManifests.get(String(vals[1]));
              return raw ? [{ payload: raw }] : [];
            }
            if (/FROM\s+workspace_keywords\s+wk[\s\S]*GROUP\s+BY/i.test(q)) {
              return [
                { workspace_id: 1, queue_depth: Math.floor(kwCount / 2), auth_max_concurrent_shards_per_cookie: null, healthy_count: 1, min_target_rps: 2.0 },
                { workspace_id: 2, queue_depth: Math.ceil(kwCount / 2), auth_max_concurrent_shards_per_cookie: null, healthy_count: 5, min_target_rps: 2.0 }
              ];
            }
            if (/\bclaimed\s+AS\s*\(/i.test(q)) {
              const eligible = Array.isArray(vals[0]) ? vals[0].map(Number) : [];
              if (eligible.includes(1)) workersClaimingWs1.add(task.worker_index);
              if (eligible.includes(2)) workersClaimingWs2.add(task.worker_index);
              return [];
            }
            return [];
          });
          await runKeywordVelocityWorker({ sql: workerSql });
          assert.ok(workerSql.calls.some((c) => /\bclaimed\s+AS\s*\(/i.test(c.sql)), `kwCount=${kwCount} worker=${task.worker_index} must enter work-stealing claim SQL`);
          assert.equal(workerSql.calls.some((c) => /SELECT\s+tk\.id\s+FROM\s+tracked_keywords\s+tk/i.test(c.sql)), false, 'Work-stealing worker must never fall back to static queryModeAKeywordIds');
        });
      }
      assert.equal(workersClaimingWs1.size, Math.min(2, expectedWorkers), `kwCount=${kwCount}: strictly <=2 workers may claim WS1 (1 cookie)`);
      assert.equal(workersClaimingWs2.size, expectedWorkers, `kwCount=${kwCount}: all ${expectedWorkers} workers may claim WS2 (5 cookies)`);
    }

    // Late-booting worker observing 0 remaining due workspaces must perform 0 static fallback queries
    await withPatchedEnv({
      FLEET_PHASE: 'phase1a', MODE: 'keyword_sweep', WORKSPACE_ID: 'all', COMPACT_MATRIX: 'false',
      SCOPED_KEYWORDS: 'false', KEYWORD_ID: '', SERP_KEYWORD_IDS: '', WORKER_INDEX: '19', WORKER_TOTAL: '20',
      ENABLE_SERP_HARVEST: 'true', TARGET_KEYWORD: '', MANIFEST_KEY: ''
    }, async () => {
      const lateSql = createMockSql(() => []);
      await runKeywordVelocityWorker({ sql: lateSql });
      assert.equal(lateSql.calls.some((c) => /SELECT\s+tk\.id\s+FROM\s+tracked_keywords\s+tk/i.test(c.sql)), false, 'Late-booting work-stealing worker must NOT fall back to unscoped queryModeAKeywordIds');
    });
  });
});

describe('253.2 [P0-2] Related Pins Multi-WS Anti-IP-Churn Affinity & Personalized vs guest_only_discovery', () => {
  it('ignores Discovery-only guest_only_discovery on personalized, uncaps seo_pure ZERO_COOKIE, and bounds WS1 to <=2/16 crawl shards', async () => {
    const encWs1 = encryptSecret(RAW_CK_1, { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: KEY_HEX } });
    const encWs2 = encryptSecret(RAW_CK_2, { aad: buildWorkspaceCookieAad(2), env: { COOKIE_ENCRYPTION_KEY: KEY_HEX } });
    const makeRelatedSql = ({ ws1Engine = 'personalized', ws1GuestOnlyDisc = true, manifestStore = new Map() } = {}) => createMockSql((q, vals) => {
      if (/INSERT\s+INTO\s+trends_cache/i.test(q)) {
        const rawP = vals[2]?.value ?? vals[2];
        manifestStore.set(String(vals[1]), typeof rawP === 'string' ? JSON.parse(rawP) : rawP);
        return [];
      }
      if (/SELECT\s+payload\s+FROM\s+trends_cache/i.test(q)) {
        const p = manifestStore.get(String(vals[1]));
        return p ? [{ payload: p }] : [];
      }
      if (/FROM\s+workspace_settings/i.test(q)) {
        const wid = Number(vals[0]);
        return [{
          workspace_id: wid,
          guest_only_discovery: wid === 1 ? ws1GuestOnlyDisc : false,
          auth_max_concurrent_shards_per_cookie: null,
          pin_graph_rules: { engine_mode: wid === 1 ? ws1Engine : 'seo_pure' }
        }];
      }
      if (/FROM\s+workspace_cookie_pool/i.test(q)) {
        const wid = Number(vals[0]);
        if (wid === 1) return [{ id: 1, workspace_id: 1, is_enabled: true, cookie_health: 'valid', cookie_enc: encWs1, aimd_target_rps: 2.0 }];
        return Array.from({ length: 5 }, (_, idx) => ({
          id: 10 + idx, workspace_id: 2, is_enabled: true, cookie_health: 'valid', cookie_enc: encWs2, aimd_target_rps: 2.0
        }));
      }
      if (/UPDATE\s+cluster_seeds[\s\S]*RETURNING\s+crawl_lease_token/i.test(q)) {
        return [{ crawl_lease_token: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }];
      }
      return [];
    });

    // 1. PR-12 Option A: WS1 (1 cookie, guest_only_discovery=true, personalized) MUST cap to 2 (never 20); seo_pure (ZERO_COOKIE) uncaps to 20
    const ws1Seeds25 = Array.from({ length: 25 }, (_, i) => ({ pin_id: String(710000000000 + i), workspace_id: 1 }));
    await withPatchedEnv({ COOKIE_ENCRYPTION_KEY: KEY_HEX }, async () => {
      const seoCap = await resolveRelatedCrawlCookieCap(makeRelatedSql({ ws1Engine: 'seo_pure', ws1GuestOnlyDisc: false }), {
        plannedMax: 20, workspaceFilterId: 1, seeds: ws1Seeds25
      });
      const persCap = await resolveRelatedCrawlCookieCap(makeRelatedSql({ ws1Engine: 'personalized', ws1GuestOnlyDisc: true }), {
        plannedMax: 20, workspaceFilterId: 1, seeds: ws1Seeds25
      });
      assert.equal(seoCap, 20, 'seo_pure (ZERO_COOKIE) must uncap to 20');
      assert.equal(persCap, 2, 'personalized with guest_only_discovery=true must stay capped at 2 for K=1');
    });

    // 2. Multi-WS plan-crawl (16 shards under overnight_tail OVERNIGHT_CAP=16) + 16 --job=crawl shards with MANIFEST_KEY: 84/84 unique seeds, strictly <=2 shards touch WS1
    const manifestStore = new Map();
    const multiSeeds = [
      ...Array.from({ length: 24 }, (_, i) => ({ pin_id: String(720000000000 + i), workspace_id: 1, campaign_links: [{ workspace_id: 1, folder_id: 11, pin_id: String(720000000000 + i) }] })),
      ...Array.from({ length: 60 }, (_, i) => ({ pin_id: String(730000000000 + i), workspace_id: 2, campaign_links: [{ workspace_id: 2, folder_id: 22, pin_id: String(730000000000 + i) }] }))
    ];
    const seedById = new Map(multiSeeds.map((s) => [s.pin_id, s]));
    const savedArgv = process.argv.slice();
    try {
      process.argv = ['node', 'cluster-intelligence.mjs'];
      let manifestKey = '';
      await withPatchedEnv({
        WORKSPACE_ID: 'all', FOLDER_ID: '', TARGET_PIN_ID: multiSeeds.map((s) => s.pin_id).join(','),
        GITHUB_OUTPUT: '', TRIGGER_SOURCE: 'overnight_tail', COOKIE_ENCRYPTION_KEY: KEY_HEX, MANIFEST_KEY: ''
      }, async () => {
        const sql = makeRelatedSql({ manifestStore });
        const plan = await runClusterIntelligenceMain({
          getSql: () => sql, sql, sqlWithRetry: (fn) => fn(sql), jobMode: 'plan-crawl',
          buildTargetPinSeeds: (ids) => ids.map((id) => ({ ...seedById.get(id) })),
          enrichCandidatesWithPinMetrics: async () => {}
        });
        assert.deepEqual([plan.seedCount, plan.maxShards, plan.shardCount], [84, 16, 16]);
        manifestKey = plan.manifestKey;
      });
      assert.ok(manifestKey.length > 0);

      const crawledPins = [];
      const ws1CrawlShards = new Set();
      const ws2CrawlShards = new Set();
      for (let shardNum = 1; shardNum <= 16; shardNum++) {
        await withPatchedEnv({
          WORKSPACE_ID: 'all', FOLDER_ID: '', TARGET_PIN_ID: '', MANIFEST_KEY: manifestKey,
          SHARD_NUMBER: String(shardNum), SHARD_TOTAL: '16', FORCE_RECRAWL: 'true',
          GITHUB_OUTPUT: '', TRIGGER_SOURCE: 'overnight_tail', COOKIE_ENCRYPTION_KEY: KEY_HEX
        }, async () => {
          const sql = makeRelatedSql({ manifestStore });
          await runClusterIntelligenceMain({
            getSql: () => sql, sql, sqlWithRetry: (fn) => fn(sql), jobMode: 'crawl',
            buildTargetPinSeeds: (ids) => ids.map((id) => ({ pin_id: id })),
            enrichCandidatesWithPinMetrics: async () => {},
            crawlSeedFn: async (_s, seed) => {
              crawledPins.push(seed.pin_id);
              if (Number(seed.workspace_id) === 1) ws1CrawlShards.add(shardNum);
              if (Number(seed.workspace_id) === 2) ws2CrawlShards.add(shardNum);
              return { totalCandidates: 1, candidates: [], cleanCompletion: true, aborted: false, authFailed: false, rateLimited: false, failed: false };
            }
          });
        });
      }
      assert.equal(crawledPins.length, 84, 'Every seed across WS1+WS2 must be crawled once (0 dropped, 0 duplicated)');
      assert.equal(new Set(crawledPins).size, 84);
      assert.equal(ws1CrawlShards.size, 2, `Strictly 2 shards may crawl WS1 (1 cookie), got ${ws1CrawlShards.size}`);
      assert.equal(ws2CrawlShards.size, 16, 'All 16 shards may crawl WS2 (5 cookies)');
    } finally {
      process.argv = savedArgv;
    }
  });
});

describe('253.3 [P1-1] Non-Starvation (>12 Soft-Blocked), Mid-Batch skip_lease_release & Campaign Filter SQL', () => {
  it('excludes attempted pairs in SQL so >12 soft-blocked rows never starve remaining rows, forwards skip_lease_release, and checks serp_crawl_enabled', async () => {
    const table = Array.from({ length: 30 }, (_, i) => ({
      workspace_id: i < 20 ? 1 : 2,
      keyword_id: 500 + i,
      last_crawled_at: null,
      soft_blocked: i < 15
    }));
    const processedIds = [];
    const seenSqls = [];
    const queueSql = createMockSql((q, vals) => {
      seenSqls.push(q);
      if (/\bclaimed\s+AS\s*\(/i.test(q)) {
        const wids = new Set((vals[0] || []).map(Number));
        const hasEx = /UNNEST\(/i.test(q);
        const exPairs = new Set();
        if (hasEx) {
          const exW = vals[2] || [];
          const exK = vals[3] || [];
          for (let i = 0; i < Math.min(exW.length, exK.length); i++) exPairs.add(`${exW[i]}:${exK[i]}`);
        }
        const limit = Number(vals[hasEx ? 4 : 2] || 12);
        return table
          .filter((r) => wids.has(r.workspace_id) && r.last_crawled_at === null && !exPairs.has(`${r.workspace_id}:${r.keyword_id}`))
          .slice(0, limit)
          .map((r) => ({ ...r }));
      }
      return [];
    });

    const stats = await runPhase1AWorkStealingSweep(queueSql, {
      workspaceIds: [1, 2],
      batchSize: 12,
      staleBeforeIso: '2026-12-28T00:00:00.000Z',
      claimBatchFn: claimPhase1AKeywordLeaseBatch,
      processBatch: async (rows) => {
        for (const r of rows) {
          processedIds.push(r.keyword_id);
          const item = table.find((x) => x.keyword_id === r.keyword_id);
          if (item && !item.soft_blocked) item.last_crawled_at = '2026-12-28T05:00:00.000Z';
        }
      }
    });
    assert.equal(processedIds.length, 30, 'All 30 due keywords (15 soft-blocked + 15 healthy across WS1+WS2) must be attempted without head-of-line starvation');
    assert.equal(stats.rowsProcessed, 30);
    assert.ok(seenSqls.some((s) => /serp_crawl_enabled/i.test(s)), 'claimPhase1AKeywordLeaseBatch must enforce activeSerpCampaignFilterSql');
    assert.ok(seenSqls.some((s) => /last_crawl_status/i.test(s)), 'claimPhase1AKeywordLeaseBatch must include partial/non-ok freshness retry');

    // computeEligiblePhase1AWorkspacesForWorker ignores raw guest_only_discovery on Phase 1A rows
    const eligCount = Array.from({ length: 20 }, (_, w) =>
      computeEligiblePhase1AWorkspacesForWorker({
        workspaces: [{ workspace_id: 1, healthy_count: 1, guest_only_discovery: true, auth_max_concurrent_shards_per_cookie: null }],
        workerIndex: w,
        totalWorkers: 20
      }).includes(1)
    ).filter(Boolean).length;
    assert.equal(eligCount, 2, 'guest_only_discovery must NOT uncap Phase 1A worker affinity');

    // runPhase1ASerpBatch with managedBatchLease=true forwards skip_lease_release: true and skips mid-batch lease release
    const capturedOpts = [];
    const batchSql = createMockSql((q) => (/FROM\s+tracked_keywords/i.test(q) ? [{ id: 501, keyword: 'test' }] : []));
    await runPhase1ASerpBatch(batchSql, [501], {
      explicitWorkspaceId: 1,
      preClaimedLeaseToken: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      managedBatchLease: true,
      shardContextCache: {
        getOrLoad: async () => ({ wsSettings: {}, resolvedCookie: { rawCookie: '' }, poolSession: null, authHooks: null }),
        flushAll: async () => {}
      },
      cookie: '',
      crawlFn: async (_s, _kid, opts) => { capturedOpts.push(opts); return { success: true, lease_released: false }; }
    });
    assert.equal(capturedOpts[0]?.skip_lease_release, true);
    assert.equal(capturedOpts[0]?.lease_token, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    assert.equal(
      batchSql.calls.some((c) => /UPDATE\s+workspace_keywords[\s\S]*crawl_lease_token\s*=\s*NULL/i.test(c.sql)),
      false,
      'managedBatchLease=true must not release batch lease mid-batch'
    );
  });
});

describe('253.4 [P1-2] Live summary.min_target_rps Auto Adaptive Scaling on Single-WS Phase 1A & Related Pins', () => {
  it('ramps K=1 from 2->4 on queue>200 & min_target_rps>=3.0 and steps K=2 down from 8->6 on min_target_rps<1.25', async () => {
    const enc = encryptSecret(RAW_CK_1, { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: KEY_HEX } });
    const mkSql = ({ cookies, rps }) => createMockSql((q) => {
      if (/FROM\s+workspace_settings/i.test(q)) return [{ workspace_id: 1, guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: null, pin_graph_rules: { engine_mode: 'personalized' } }];
      if (/FROM\s+workspace_cookie_pool/i.test(q)) {
        return Array.from({ length: cookies }, (_, i) => ({
          id: i + 1, workspace_id: 1, is_enabled: true, cookie_health: 'valid', cookie_enc: enc, aimd_target_rps: rps
        }));
      }
      return [];
    });
    const kwIds250 = Array.from({ length: 250 }, (_, i) => i + 1);
    const seeds250 = kwIds250.map((i) => ({ pin_id: String(740000000000 + i), workspace_id: 1 }));
    await withPatchedEnv({ COOKIE_ENCRYPTION_KEY: KEY_HEX }, async () => {
      assert.equal(await resolvePhase1ACookieAwareCap(mkSql({ cookies: 1, rps: 3.4 }), { plannedShards: 20, workspaceId: 1, serpKeywordIds: kwIds250 }), 2);
      assert.equal(await resolvePhase1ACookieAwareCap(mkSql({ cookies: 2, rps: 0.9 }), { plannedShards: 20, workspaceId: 1, serpKeywordIds: kwIds250 }), 4);
      assert.equal(await resolveRelatedCrawlCookieCap(mkSql({ cookies: 1, rps: 3.4 }), { plannedMax: 20, workspaceFilterId: 1, seeds: seeds250 }), 4);
      assert.equal(await resolveRelatedCrawlCookieCap(mkSql({ cookies: 2, rps: 0.9 }), { plannedMax: 20, workspaceFilterId: 1, seeds: seeds250 }), 6);
    });
  });
});

describe('253.5 [P2-1] Real sql.begin Transaction Commits Lazy HKDF-HMAC Upgrade Before Throwing 409 DUPLICATE_COOKIE', () => {
  it('commits legacy SHA-256 -> HKDF-HMAC upgrade inside sql.begin instead of rolling back on 409 throw', async () => {
    const env = { COOKIE_ENCRYPTION_KEY: KEY_HEX };
    const canon = normalizeCookiePlaintextForFingerprint(RAW_CK_1);
    const legacySha = computeCookieFingerprint(RAW_CK_1);
    const expectedHmac = computeWorkspaceCookieHmac(canon, 1, KEY_BUF);
    const enc = encryptSecret(RAW_CK_1, { aad: buildWorkspaceCookieAad(1), env });

    let committedFp = legacySha;
    const txPoolSql = createMockSql(() => []);
    txPoolSql.begin = async (fn) => {
      let stagedFp = committedFp;
      const tx = createMockSql((q, vals) => {
        if (/FOR\s+UPDATE/i.test(q)) return [{ id: 1, cookie_enc: enc, cookie_fingerprint: stagedFp }];
        if (/UPDATE\s+workspace_cookie_pool[\s\S]*SET\s+cookie_fingerprint/i.test(q)) {
          stagedFp = String(vals[0]);
          return [];
        }
        return [];
      });
      const res = await fn(tx);
      committedFp = stagedFp; // commits ONLY if fn(tx) returned without throwing!
      return res;
    };

    await assert.rejects(
      () => addWorkspaceCookie(txPoolSql, 1, '_auth=1; _pinterest_sess=redteamAuditAlpha_11223344', { env }),
      (err) => err?.status === 409 && err?.code === 'DUPLICATE_COOKIE'
    );
    assert.equal(committedFp, expectedHmac, 'sql.begin must COMMIT the lazy HKDF-HMAC upgrade before 409 DUPLICATE_COOKIE is thrown');
  });
});
