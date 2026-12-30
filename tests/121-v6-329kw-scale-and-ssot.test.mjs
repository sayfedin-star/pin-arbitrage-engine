/**
 * tests/121-v6-329kw-scale-and-ssot.test.mjs
 *
 * V6 Zero-Patch / 100% SSOT Synthetic Scale & Invariant Stress Suite (329-500 kw):
 * 1. Relational newborn_cluster_keywords chunked build, Global SSOT read-through,
 *    7d/30d/1y Idea Header === Row #1 parity & Hybrid Direct (<=9) vs Fleet (202 cluster_sync) Enrich.
 * 2. Atomic 350-500 kw folder+intake with 0-orphan dispatch rollback, Chained SERP -> Newborn
 *    ('waiting_for_serp') -> Unified Fan-Out (<=9 inputs) & Fail-Forward recovery.
 * 3. 20-shard parallel Auth (>1200, batched telemetry, 1st 429/Retry-After cooldown), uncapped
 *    Newborn (ideas_feeds >10 kw, max_boards_per_keyword=5 + shardSeenBoardIds dedupe, re-hunt >100 kw)
 *    & Guest SERP evergreen (>30d, maxAgeDays: 0) retention.
 * 4. Exact Buffer.byteLength < 65,536 B wire budgets at 500 kw across all 4 hot endpoints +
 *    Acorn Strict UTC AST gate verification.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as acorn from 'acorn';

import { upsertClusterKeywords } from '../src/modules/newborn/cluster-keywords-repo.mjs';
import { syncSeedIdeaPageFromCanonicalRow } from '../src/modules/newborn/cluster-builder-scoring.mjs';
import { hydrateTermsFromGlobalKnowledge } from '../src/modules/keywords/taxonomy-knowledge-ssot.mjs';
import { executePostCrawlFanout, _resetFanoutBurstWindowForTest } from '../src/modules/fanout/post-crawl-fanout.mjs';
import { reapStaleNewbornRuns } from '../src/modules/newborn/run-queue-state.mjs';
import { runWorkspaceAuthSession } from '../src/modules/workspaces/auth-session-guard.mjs';
import { runDiscoverySurfacePaths } from '../src/modules/newborn/harvester-surfaces.mjs';
import { runBoardDiscoveryPath } from '../src/modules/newborn/harvester-surfaces-helpers.mjs';
import { normalizeNewbornSettings } from '../src/modules/newborn/settings-defaults.mjs';
import { triggerManualFolderNewbornHunt } from '../src/modules/newborn/rehunt-scheduler.mjs';
import { extractGuestOrganicCandidates, resolveGuestCandidatesWithMultiSignal } from '../src/modules/keywords/serp-guest-resolver.mjs';
import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import { inspectRuntimeStrictUtcHygieneForTest } from '../scripts/lib/dag-ast-hygiene.mjs';
import { TEST_API_KEY, createMockSql, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

const AUTH_HDR = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
const GH_ENV = { GITHUB_TOKEN: 'ghp_scale_test_token_123456', GITHUB_REPOSITORY: 'owner/pae-repo', GITHUB_REF: 'main' };
const unwrapJson = (v) => {
  const raw = v && typeof v === 'object' && 'value' in v ? v.value : v;
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
};
const makeKeywords = (n, prefix = 'autumn decor idea') =>
  Array.from({ length: n }, (_, i) => `${prefix} ${String(i + 1).padStart(3, '0')}`);

describe('121.1 Pillar 1 — 350-500 kw Relational Cluster, Global SSOT, Growth Parity & Hybrid Enrich', () => {
  it('chunks 350-kw relational upsert (300+50), reads through PIT + predicted_peaks_90d, locks Header===Row#1 parity & Hybrid Enrich', async () => {
    const terms350 = makeKeywords(350, 'fall centerpiece');
    const upsertedChunks = [];
    const upsertSql = createMockSql((q, vals) => {
      if (/INSERT INTO newborn_cluster_keywords/i.test(q)) {
        const batch = vals.map(unwrapJson).find((v) => Array.isArray(v)) || [];
        upsertedChunks.push(batch);
      }
      return [];
    });
    const upRes = await upsertClusterKeywords(upsertSql, {
      clusterId: 77,
      workspaceId: 1,
      keywords: [...terms350].reverse().map((kw, i) => ({ keyword: kw, sources: ['trends'], cluster_score: 50 + (i % 40) }))
    });
    assert.deepEqual([upRes, upsertedChunks.length, upsertedChunks[0].length, upsertedChunks[1].length], [350, 2, 300, 50]);
    assert.ok(upsertedChunks[0][0].normalized_keyword < upsertedChunks[0][1].normalized_keyword, 'Chunked rows must be deterministically sorted');

    // Global Knowledge SSOT Read-Through from PIT + trends_cache('predicted_peaks_90d')
    const nowIso = new Date().toISOString();
    const ssotSql = createMockSql((q) => {
      if (/FROM UNNEST/i.test(q) && /pinterest_interest_taxonomy/i.test(q) && /trends_cache/i.test(q)) {
        return [{
          term: 'fall centerpiece 001', slug: 'fall-centerpiece-001', mapped: true,
          pit_interest_id: '991234', canonical_url: '/ideas/fall-centerpiece-001/991234/',
          pit_search_volume: 125000, has_explicit_volume: true,
          breadcrumbs: [{ name: 'Home Decor' }, { name: 'Autumn' }],
          pit_updated_at: nowIso,
          peak_payload: { weekly_change: 42, monthly_change: 118, yearly_change: 260, predicted_90d_growth: 74, predicted_peak_date: '2026-10-15', last_enriched_at: nowIso },
          peak_updated_at: nowIso
        }];
      }
      return [];
    });
    const knowledge = await hydrateTermsFromGlobalKnowledge(ssotSql, ['fall centerpiece 001'], { country: 'US' });
    const k0 = knowledge.get('fall centerpiece 001');
    assert.deepEqual(
      [k0.mapped, k0.interest_id, k0.search_volume, k0.weekly_change, k0.monthly_change, k0.yearly_change, k0.predicted_90d_growth, k0.predicted_peak_date],
      [true, '991234', 125000, 42, 118, 260, 74, '2026-10-15']
    );

    // 7d/30d/1y Growth Parity: Idea Page Header === Cluster Table Row #1
    const row1 = {
      keyword: 'fall centerpiece 001', interest_id: '991234', has_taxonomy: true, volume: 125000,
      weekly_change: 42, monthly_change: 118, yearly_change: 260,
      predicted_90d_growth: 74, predicted_peak_date: '2026-10-15', last_enriched_at: nowIso
    };
    const syncedHeader = syncSeedIdeaPageFromCanonicalRow({ found: true, term: 'fall centerpiece 001', weekly_change: 5, monthly_change: 9, yearly_change: 12 }, 'fall centerpiece 001', row1);
    assert.deepEqual(
      [syncedHeader.weekly_change, syncedHeader.monthly_change, syncedHeader.yearly_change, syncedHeader.predicted_90d_growth, syncedHeader.predicted_peak_date, syncedHeader.internal_search_count],
      [row1.weekly_change, row1.monthly_change, row1.yearly_change, row1.predicted_90d_growth, row1.predicted_peak_date, row1.volume]
    );

    // Enrich All: Test-env direct succeeds without artificial 10-kw cap, Prod forces Fleet 202 even on <=10 kws (zero bounded-direct bypass), Fleet default (HTTP 202 cluster_sync)
    const mkClusterRows = (n) => makeKeywords(n, 'fall centerpiece').map((kw, i) => ({
      keyword: kw, normalized_keyword: kw, slug: kw.replace(/\s+/g, '-'),
      sources: ['trends'], sort_score: 100 - (i % 50), metadata: { volume_enriched: false }
    }));
    const runEnrich = async (rowCount, payload, extraEnv = {}) => {
      const ghDispatches = [];
      const rows = mkClusterRows(rowCount);
      const sql = createMockSql((q) => {
        if (/FROM workspaces\b/i.test(q)) return [{ id: 1, name: 'WS1', slug: 'ws1', is_default: true }];
        if (/FROM newborn_keyword_clusters/i.test(q) && !/^\s*UPDATE\b/i.test(q)) return [{ id: 77, workspace_id: 1, seed_keyword: 'fall centerpiece 001', country: 'US', l1_interest: 'all', idea_page: {}, discovered_accounts: [], keyword_count: rowCount, enriched_count: 0, metadata: {}, created_at: nowIso }];
        if (/FROM newborn_cluster_keywords/i.test(q)) return (/COUNT\(\*\)/i.test(q) && !/OVER\s*\(/i.test(q)) ? [{ total: rowCount, enriched_count: 0, failed_count: 0, predicted_count: 0 }] : rows;
        return [];
      });
      const app = await createPooledTestApp({ sql, env: { ...GH_ENV, ...extraEnv } });
      try {
        return await withMockedGlobalFetch(async (url, init) => {
          const u = String(url);
          if (u.includes('/actions/workflows/')) { ghDispatches.push({ url: u, body: JSON.parse(String(init?.body || '{}')) }); return new Response(null, { status: 204 }); }
          if (u.includes('InterestResource')) return new Response(JSON.stringify({ resource_response: { data: { id: '991234', internal_search_count: 85000 } } }), { status: 200, headers: { 'content-type': 'application/json' } });
          return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
        }, async () => {
          const res = await app.inject({ method: 'POST', url: '/api/newborn/cluster/enrich', headers: AUTH_HDR, payload: JSON.stringify({ cluster_id: 77, ...payload }) });
          return { status: res.statusCode, body: res.json(), ghDispatches };
        });
      } finally { await app.close(); }
    };

    const directOk = await runEnrich(11, { execution_mode: 'direct', batch_limit: 11 });
    assert.deepEqual([directOk.status, directOk.ghDispatches.length], [200, 0]);
    const prodForcedFleet = await runEnrich(5, { execution_mode: 'direct' }, { NODE_ENV: 'production' });
    assert.deepEqual([prodForcedFleet.status, prodForcedFleet.body.execution_mode, prodForcedFleet.body.mode, prodForcedFleet.ghDispatches.length], [202, 'fleet', 'cluster_sync', 1]);
    const fleet202 = await runEnrich(350, {});
    assert.deepEqual([fleet202.status, fleet202.body.execution_mode, fleet202.body.mode, fleet202.ghDispatches.length], [202, 'fleet', 'cluster_sync', 1]);
    assert.ok(fleet202.ghDispatches[0].url.includes('taxonomy-harvester.yml') && fleet202.ghDispatches[0].body.inputs.mode === 'cluster_sync');
    assert.ok(Object.keys(fleet202.ghDispatches[0].body.inputs).length <= 9, 'Workflow dispatch inputs must stay <= 9');
  });
});

describe('121.2 Pillar 2 — Atomic 350 kw Intake + 0-Orphan Rollback, Chained Pipeline & Fail-Forward', () => {
  it('rolls back atomic create_folder on 503 (0 orphans), chains SERP->Newborn(<=9 inputs)->Fan-Out & recovers fail-forward', async () => {
    const terms350 = makeKeywords(350, 'velvet sofa');
    const makeAtomicDb = () => {
      let nextKwId = 1000;
      const st = { folders: new Map(), tk: new Map(), wk: new Set(), kfi: new Set(), nbRuns: new Map() };
      const sql = createMockSql((q, vals) => {
        if (/FROM workspaces\b/i.test(q)) return [{ id: 1, name: 'WS1', slug: 'ws1', is_default: true }];
        if (/FROM workspace_settings\b/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 25, execution_mode: 'fleet', pin_graph_rules: {}, extraction_targets: {} }];
        if (/FROM newborn_settings\b/i.test(q)) return [{ workspace_id: 1, settings_json: {} }];
        if (/FROM newborn_keyword_clusters\b/i.test(q)) return [{ id: 77, workspace_id: 1, seed_keyword: 'velvet sofa 001' }];
        if (/INSERT INTO keyword_folders/i.test(q)) {
          const f = { id: 505, workspace_id: 1, name: String(vals[0] || 'Scale 350'), source_cluster_id: 77, serp_crawl_enabled: true, velocity_tracking_enabled: true, newborn_crawl_enabled: true, serp_top_n: 25, pin_graph_rules: {}, metadata: {} };
          st.folders.set(f.id, f);
          return [structuredClone(f)];
        }
        if (/DELETE FROM keyword_folders/i.test(q)) { st.folders.delete(Number(vals[0])); return []; }
        if (/FROM keyword_folders\b/i.test(q)) return st.folders.has(505) ? [structuredClone(st.folders.get(505))] : [];
        if (/INSERT INTO tracked_keywords/i.test(q)) {
          const arr = vals.map(unwrapJson).find((v) => Array.isArray(v)) || [];
          return arr.map((x) => { const r = { id: nextKwId++, keyword: x.keyword, canonical_keyword: x.keyword.replace(/\s+/g, '-'), category: 'General' }; st.tk.set(r.id, r); return { ...r, was_inserted: true }; });
        }
        if (/INSERT INTO workspace_keywords/i.test(q)) { const ids = vals.find(Array.isArray) || []; ids.forEach((id) => st.wk.add(id)); return ids.map((id) => ({ keyword_id: id, was_inserted: true })); }
        if (/INSERT INTO keyword_folder_items/i.test(q)) { const ids = vals.find(Array.isArray) || []; ids.forEach((id) => st.kfi.add(id)); return ids.map((id) => ({ keyword_id: id, was_inserted: true })); }
        if (/INSERT INTO newborn_runs/i.test(q)) {
          const status = q.includes("'waiting_for_serp'") || vals.includes('waiting_for_serp') ? 'waiting_for_serp' : 'queued';
          const run = { id: 8801, workspace_id: 1, folder_id: 505, status, execution_mode: 'fleet', shards_total: 20 };
          st.nbRuns.set(run.id, run);
          return [structuredClone(run)];
        }
        if (/DELETE FROM newborn_runs/i.test(q)) { st.nbRuns.delete(Number(vals[0])); return []; }
        if (/DELETE FROM keyword_folder_items/i.test(q)) { (vals.find(Array.isArray) || []).forEach((id) => st.kfi.delete(id)); return []; }
        if (/DELETE FROM workspace_keywords/i.test(q)) { (vals.find(Array.isArray) || []).forEach((id) => st.wk.delete(id)); return []; }
        if (/DELETE FROM tracked_keywords/i.test(q)) { (vals.find(Array.isArray) || []).forEach((id) => st.tk.delete(id)); return []; }
        return [];
      });
      return { sql, st };
    };

    // 1. Simulated GHA 503 failure -> atomic rollback leaves 0 orphan folders & 0 orphan waiting_for_serp runs
    const failDb = makeAtomicDb();
    const failApp = await createPooledTestApp({ sql: failDb.sql, env: GH_ENV });
    try {
      await withMockedGlobalFetch(async () => new Response('gha down', { status: 503 }), async () => {
        const res = await failApp.inject({
          method: 'POST', url: '/api/keywords/intake', headers: AUTH_HDR,
          payload: JSON.stringify({ keywords: terms350, create_folder: { name: 'Scale 350 Rollback', source_cluster_id: 77 } })
        });
        assert.deepEqual([res.statusCode, res.json().error], [503, 'GITHUB_DISPATCH_FAILED']);
        assert.deepEqual([failDb.st.folders.size, failDb.st.nbRuns.size, failDb.st.tk.size], [0, 0, 0], 'Dispatch failure must leave 0 orphan folders, runs, or keywords');
      });
    } finally { await failApp.close(); }

    // 2. Success -> 1 SERP workflow dispatch (<=9 inputs), Newborn staged waiting_for_serp (0 immediate newborn dispatches)
    const okDb = makeAtomicDb();
    const okApp = await createPooledTestApp({ sql: okDb.sql, env: GH_ENV });
    const intakeDispatches = [];
    let batchId = null;
    try {
      await withMockedGlobalFetch(async (url, init) => {
        intakeDispatches.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
        return new Response(null, { status: 204 });
      }, async () => {
        const res = await okApp.inject({
          method: 'POST', url: '/api/keywords/intake', headers: AUTH_HDR,
          payload: JSON.stringify({ keywords: terms350, create_folder: { name: 'Scale 350 Live', source_cluster_id: 77 } })
        });
        assert.equal(res.statusCode, 200);
        const body = res.json();
        batchId = body.intake_batch_id;
        assert.deepEqual([body.folder_id, body.keywords.length, body.newborn_run.chained, body.newborn_run.status], [505, 350, true, 'waiting_for_serp']);
        assert.equal(intakeDispatches.length, 1);
        assert.ok(intakeDispatches[0].url.includes('keyword-intelligence-velocity.yml'));
        assert.ok(Object.keys(intakeDispatches[0].body.inputs).length <= 9, 'SERP workflow inputs must be <= 9');
      });
    } finally { await okApp.close(); }

    // 3. Chained Handoff SERP -> Newborn (defer Stage-3 prongs) + Fail-Forward on dispatch failure & stale reap
    _resetFanoutBurstWindowForTest();
    let prongProbeCount = 0;
    const handoffSql = createMockSql((q) => (/UPDATE newborn_runs/i.test(q) && /waiting_for_serp/i.test(q)
      ? [{ id: 8801, workspace_id: 1, folder_id: 505, cluster_id: 77, shards_total: 20 }]
      : []));
    const nbDispatches = [];
    const deferredOut = await executePostCrawlFanout({
      sql: handoffSql, env: GH_ENV, workspaceId: 1, folderId: 505, intakeBatchId: batchId, coalesceWindowMs: 0,
      dispatchWorkflowFn: async (_env, spec) => { nbDispatches.push(spec); return { ok: true, status: 204 }; },
      probes: { taxonomy: async () => { prongProbeCount++; return { due: false }; }, creators: async () => { prongProbeCount++; return { due: false }; }, domains: async () => { prongProbeCount++; return { due: false }; } }
    });
    assert.deepEqual([deferredOut.deferred_for_chained_newborn, deferredOut.chained_newborn_run_id, nbDispatches.length, prongProbeCount], [true, 8801, 1, 0]);
    assert.equal(nbDispatches[0].workflowFile, 'newborn-hunter.yml');
    assert.ok(Object.keys(nbDispatches[0].inputs).length <= 9);

    _resetFanoutBurstWindowForTest();
    const failFwdOut = await executePostCrawlFanout({
      sql: handoffSql, env: GH_ENV, workspaceId: 1, folderId: 505, intakeBatchId: batchId, coalesceWindowMs: 0,
      dispatchWorkflowFn: async () => ({ ok: false, status: 503, error: 'GHA 503' }),
      probes: { taxonomy: async () => { prongProbeCount++; return { due: false }; }, creators: async () => { prongProbeCount++; return { due: false }; }, domains: async () => { prongProbeCount++; return { due: false }; } }
    });
    assert.equal(failFwdOut.deferred_for_chained_newborn, false);
    assert.equal(prongProbeCount, 3, 'Failed chained handoff must fail-forward into Stage-3 prongs');

    // 4. Stale waiting_for_serp reaper triggers schedulePostCrawlFanout fail-forward + workflow hygiene passes
    const bgTasks = [];
    const reapSql = createMockSql((q) => (/UPDATE newborn_runs nr/i.test(q) ? [{ id: 8802, prev_status: 'waiting_for_serp', workspace_id: 1, folder_id: 505 }] : []));
    const reaped = await reapStaleNewbornRuns(reapSql, { workspaceId: 1, env: GH_ENV, ctx: { waitUntil: (p) => bgTasks.push(Promise.resolve(p)) } });
    await Promise.allSettled(bgTasks);
    assert.deepEqual([reaped.reapedCount, reaped.reapedIds, bgTasks.length], [1, [8802], 1]);
    const wfHygiene = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.equal(wfHygiene.ok, true, `Workflow hygiene failed: ${wfHygiene.errors.join('; ')}`);
  });
});

describe('121.3 Pillar 3 — 20-Shard Parallel Auth, Uncapped Newborn + Intra-Shard Dedupe & Evergreen Guest SERP', () => {
  it('runs 20 concurrent Auth shards (>1200, batched flush, 1st 429 cooldown), uncapped Newborn/re-hunt & evergreen Guest SERP', async () => {
    // 1. 20-shard parallel Auth: >1200 daily volume, 0 lease_busy, batched telemetry flush, 1st 429 cooldown gate
    let flushSqlCalls = 0;
    let cooldownWrites = 0;
    let aimdGen = 1;
    let aimdRps = 2.0;
    let aimdStrikes = 0;
    const authSql = createMockSql((q, vals) => {
      if (/FROM workspace_cookie_pool/i.test(q)) {
        return [{ id: 1, workspace_id: 1, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null, auth_daily_date: '2026-12-19', auth_daily_requests: 1500, aimd_target_rps: aimdRps, aimd_generation: aimdGen, backoff_strike_count: aimdStrikes }];
      }
      if (/auth_daily_requests\s*=\s*CASE/i.test(q)) { flushSqlCalls += 1; return [{ auth_daily_requests: 1525 }]; }
      if (/auth_cooldown_until\s*=\s*GREATEST/i.test(q)) {
        cooldownWrites += 1;
        aimdGen += 1;
        aimdRps = Number(vals?.[0] ?? aimdRps);
        aimdStrikes = Number(vals?.[1] ?? aimdStrikes);
        return [{ id: 1, aimd_target_rps: aimdRps, aimd_generation: aimdGen, backoff_strike_count: aimdStrikes, auth_cooldown_until: new Date(Date.now() + 900_000).toISOString() }];
      }
      return [];
    });
    const shardResults = await Promise.all(Array.from({ length: 20 }, (_, i) =>
      runWorkspaceAuthSession(authSql, 1, async ({ authHooks }) => {
        for (let r = 0; r < 5; r++) {
          const pre = await authHooks.beforeAuthRequest();
          assert.equal(pre.blocked, false, 'Parallel Auth must never block at >1200 requests');
          await authHooks.onAuthSuccess();
        }
        return { ok: true, shard: i };
      }, { cookieId: 1, cookieSource: 'workspace:1:pool:1' })
    ));
    assert.equal(shardResults.every((r) => r.ok), true);
    assert.equal(flushSqlCalls, 20, 'Each shard flushes 5 requests in 1 batched delta SQL write instead of 100 writes');

    // Cooldown triggers immediately on 1st bare 429 (threshold = 1) or explicit Retry-After; 200 resets streak
    await runWorkspaceAuthSession(authSql, 1, async ({ authHooks }) => {
      await authHooks.onAuthCooldown({ status: 429, retryAfterSec: 0 });
      assert.deepEqual([cooldownWrites, authHooks.getState().consecutive429Count], [1, 1], '1st bare 429 must trip per-cookie cooldown immediately');
      await authHooks.onAuthCooldown({ status: 429, retryAfterSec: 0 });
      assert.deepEqual([cooldownWrites, authHooks.getState().consecutive429Count], [2, 2], '2nd consecutive 429 must also persist cooldown');
      await authHooks.onAuthSuccess();
      assert.equal(authHooks.getState().consecutive429Count, 0, '200 OK must reset consecutive429Count');
      await authHooks.onAuthCooldown({ status: 429, retryAfter: '120', retryAfterSec: 120 });
      assert.deepEqual([cooldownWrites, authHooks.getState().consecutive429Count], [3, 1], 'Explicit Retry-After must trip per-cookie cooldown immediately');
    }, { cookieId: 1, cookieSource: 'workspace:1:pool:1' });

    // 2. Uncapped Newborn ideas_feeds (>10 kw = 14 kw)
    const seenIdeasQueries = [];
    const queries14 = makeKeywords(14, 'cozy patio');
    const nbSettings = normalizeNewbornSettings({
      discovery: { surfaces: { pin_serp_capsules: { enabled: false }, ideas_feeds: { enabled: true, max_pages: 1, target_pins: 25 }, fresh_boards: { enabled: false }, board_feed: { enabled: false }, board_more_ideas: { enabled: false }, home_feed: { enabled: false }, growing_trends: { enabled: false }, zero_query_popular: { enabled: false } } }
    });
    const router14 = {
      canUseAuthSession: false,
      requestJson: async (url) => {
        const u = String(url);
        const opts = JSON.parse(new URL(u).searchParams.get('data') || '{}')?.options || {};
        if (u.includes('InterestResource/get')) {
          const slug = String(opts.interest || '').replace(/-/g, ' ');
          seenIdeasQueries.push(slug);
          return { ok: true, data: { resource_response: { data: { id: '9001', key: slug, url_name: opts.interest, ideas_klp_pivots: [], seo_related_interests: [] } } } };
        }
        return { ok: true, data: { resource_response: { data: { results: [] }, bookmark: '-end-' } } };
      }
    };
    await runDiscoverySurfacePaths({
      sql: null, router: router14, settings: nbSettings, settingsOverrides: null, options: {}, wid: 1, numericFolderId: null, numericClusterId: null,
      cleanSeeds: queries14, cleanSeedBoards: [], hasExplicitIntent: true, isShardMode: true, numericShardIndex: 1, nowMs: Date.now(), signal: null,
      funnel: { pages_scrolled: 0, scrolled_pins: 0, boards_scanned: 0 }, candidateMap: new Map(), activeQueryPool: new Set(queries14),
      discoveredCapsules: new Set(), discoveredTrends: [], freshBoardsDiscovered: [], surfacesExecuted: [], ingestCandidate: () => {},
      reportProgress: async () => {}, state: { runIdeaPage: null, cancelledTriggered: false, salvageTriggered: false, stopReason: null }
    });
    assert.equal(new Set(seenIdeasQueries).size, 14, 'ideas_feeds must run ALL 14 keywords uncapped (0 hidden 10-kw cap)');

    // 3. Fair max_boards_per_keyword=5 + intra-shard shardSeenBoardIds dedupe preserving multi-keyword roots
    const nowBoardMs = Date.parse('2026-12-19T12:00:00Z');
    const freshBoardIso = new Date(nowBoardMs - 2 * 86_400_000).toISOString();
    const expandedBoards = [];
    const attributed = [];
    const shardSeenBoardIds = new Map();
    const boardSettings = normalizeNewbornSettings({ discovery: { surfaces: { fresh_boards: { enabled: true, max_boards_per_keyword: 5 }, board_feed: { enabled: true, max_pages: 1 }, board_more_ideas: { enabled: false } } } });
    const sharedBoardRouter = {
      canUseAuthSession: false,
      requestJson: async (url) => {
        const u = String(url);
        const opts = JSON.parse(new URL(u).searchParams.get('data') || '{}')?.options || {};
        if (u.includes('BaseSearchResource/get') && opts.scope === 'boards') {
          const q = String(opts.query || '').toLowerCase();
          const base = q === 'kw alpha' ? 710000 : 720000;
          const results = [
            { id: '700999', name: 'Kw Alpha Kw Beta Shared', url: '/chef/shared/', board_order_modified_at: freshBoardIso, pin_count: 50, follower_count: 500 },
            ...Array.from({ length: 6 }, (_, i) => ({ id: String(base + i), name: `${q} b${i}`, url: `/chef/${base + i}/`, board_order_modified_at: freshBoardIso, pin_count: 40, follower_count: 100 }))
          ];
          return { ok: true, data: { resource_response: { data: { results }, bookmark: '-end-' } } };
        }
        if (u.includes('BoardFeedResource/get')) {
          expandedBoards.push(String(opts.board_id));
          return { ok: true, data: { resource_response: { data: [{ id: `990000${opts.board_id}`, title: 'Decor Pin' }], bookmark: '-end-' } } };
        }
        return { ok: false, data: null };
      }
    };
    await runBoardDiscoveryPath({
      router: sharedBoardRouter, settings: boardSettings, settingsOverrides: null, surfacesCfg: boardSettings.discovery.surfaces,
      boardQueriesToRun: ['kw alpha', 'kw beta'], boardSlicesByQuery: null, cleanSeedBoards: [], shardSeenBoardIds,
      nowMs: nowBoardMs, signal: null, funnel: { boards_scanned: 0, pages_scrolled: 0 }, freshBoardsDiscovered: [], surfacesExecuted: [],
      ingestPinsWithRoot: (_pins, roots) => { attributed.push(roots); },
      runZoneABurst: (fn) => fn(sharedBoardRouter), isZoneADisabled: () => true, isHalted: () => false
    });
    assert.equal(expandedBoards.filter((id) => id === '700999').length, 1, 'Shared board must be fetched/expanded ONCE per shard');
    assert.equal(expandedBoards.length, 9, '5 boards for kw alpha + 4 unique new boards for kw beta (shared deduped)');
    assert.deepEqual([...shardSeenBoardIds.get('700999').matched_seed_queries].sort(), ['kw alpha', 'kw beta']);
    assert.ok(attributed.some((r) => Array.isArray(r) && r.includes('kw alpha') && r.includes('kw beta')));

    // 4. Manual re-hunt uncapped >100 kw (130 kw)
    const rehuntSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 505, workspace_id: 1, name: 'Big Campaign', newborn_crawl_enabled: true, metadata: {} }];
      if (/FROM keyword_folder_items/i.test(q)) return makeKeywords(130, 'rehunt kw').map((keyword) => ({ keyword }));
      if (/FROM newborn_runs/i.test(q)) return [];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, execution_mode: 'fleet', newborn_settings: {}, pin_graph_rules: {} }];
      if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 8810, workspace_id: 1, folder_id: 505, status: 'queued', execution_mode: 'fleet', shards_total: 20 }];
      return [];
    });
    const rehuntOut = await withMockedGlobalFetch(
      async () => new Response(null, { status: 204 }),
      () => triggerManualFolderNewbornHunt(rehuntSql, { folderId: 505, workspaceId: 1, env: GH_ENV })
    );
    assert.deepEqual([rehuntOut.ok, rehuntOut.keywords_count], [true, 130]);

    // 5. Evergreen Guest SERP (>30d, maxAgeDays: 0) retention
    const evergreenSig = 'abcdef0123456789abcdef0123456789';
    const oldCreatedIso = new Date(Date.now() - 240 * 86_400_000).toISOString();
    const guestSql = createMockSql((q) => (/universal_master_pins/i.test(q)
      ? [{ pin_id: '912345678901', image_signature: evergreenSig, created_at_pinterest: oldCreatedIso, pin_status: 'live' }]
      : []));
    const { candidates: guestCands } = extractGuestOrganicCandidates([{
      id: 'e1_evergreen', type: 'pin', image_signature: evergreenSig, created_at: oldCreatedIso,
      images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/cc/${evergreenSig}.jpg` } }
    }]);
    const guestOut = await resolveGuestCandidatesWithMultiSignal(guestSql, {
      workspaceId: 1, keywordId: 42, guestCandidates: guestCands
    });
    assert.deepEqual([guestOut.resolvedGuestPins.length, guestOut.resolvedGuestPins[0].pin_id], [1, '912345678901']);
  });
});

describe('121.4 Pillar 4 — < 65,536 B Wire Budgets at 500 kw & Strict UTC Acorn AST Gate', () => {
  it('enforces Buffer.byteLength < 65,536 B on all 4 hot endpoints at 500 kw and validates Strict UTC AST gate', async () => {
    const terms500 = makeKeywords(500, 'minimalist kitchen shelving');
    const nowIso = new Date().toISOString();
    const pins50 = Array.from({ length: 50 }, (_, i) => ({
      pin_id: String(880000000001 + i), title: `Kitchen Shelf Pin #${i + 1}`,
      domain: `decorblog${i % 10}.com`, clean_domain: `decorblog${i % 10}.com`,
      destination_url: `https://decorblog${i % 10}.com/shelf-${i + 1}`,
      image_url: `https://i.pinimg.com/736x/aa/bb/cc/${String(i + 1).padStart(32, '0')}.jpg`,
      save_count: 500 + i * 10, repin_count: 100 + i, daily_save_velocity: 12.5,
      has_active_rank: true, has_vault_rank: false,
      rankings: [{ keyword_id: i + 1, keyword: terms500[i], rank_position: 1, is_displaced: false }],
      visual_annotations: [{ name: 'Kitchen Decor' }, { name: 'Open Shelving' }]
    }));
    const sql500 = createMockSql((q) => {
      if (/FROM workspaces\b/i.test(q)) return [{ id: 1, name: 'WS1', slug: 'ws1', is_default: true }];
      if (/WITH membership_union AS MATERIALIZED/i.test(q) && /paged_enriched AS/i.test(q)) return pins50;
      if (/FROM keyword_folder_items i/i.test(q) && /pin_count/i.test(q)) {
        return terms500.map((keyword, idx) => ({ id: idx + 1, keyword, pin_count: idx < 50 ? 2 : 0 }));
      }
      if (/FROM keyword_folders\b/i.test(q)) {
        return [{
          id: 505, workspace_id: 1, name: 'Scale 500 Campaign', source_cluster_id: 77,
          keyword_count: 500, item_count: 500, unique_pins_count: 50, total_unique_pins: 50,
          active_pins_count: 50, vault_pins_count: 0, domain_count: 10, pinned_domain_count: 0,
          discovered_creator_count: 5, newborn_inbox_count: 0, promoted_ads_count: 0,
          pin_graph_seeds_count: 0, taxonomy_terms_count: 20, metadata: {},
          keywords_preview: terms500.slice(0, 3), created_at: nowIso, updated_at: nowIso
        }];
      }
      if (/FROM keyword_folder_items/i.test(q)) {
        return terms500.map((keyword, idx) => ({ id: idx + 1, keyword_id: idx + 1, keyword, active_pin_count: idx < 50 ? 2 : 0 }));
      }
      if (/FROM newborn_keyword_clusters/i.test(q)) {
        return [{ id: 77, workspace_id: 1, folder_id: 505, seed_keyword: terms500[0], country: 'US', l1_interest: 'all', idea_page: { found: true, term: terms500[0] }, discovered_accounts: [], keyword_count: 500, enriched_count: 500, metadata: {}, created_at: nowIso }];
      }
      if (/FROM newborn_cluster_keywords/i.test(q)) {
        if (/COUNT\(\*\)/i.test(q) && !/OVER\s*\(/i.test(q)) return [{ total: 500, enriched_count: 500, failed_count: 0, predicted_count: 100 }];
        return terms500.slice(0, 50).map((kw, i) => ({ keyword: kw, normalized_keyword: kw, slug: kw.replace(/\s+/g, '-'), sources: ['trends'], sort_score: 100 - i, total_count: 500, metadata: { volume: 10000 + i * 100, volume_enriched: true } }));
      }
      return [];
    });

    const app = await createPooledTestApp({ sql: sql500 });
    try {
      const rFolder = await app.inject({ method: 'GET', url: '/api/folders/505', headers: AUTH_HDR });
      const bFolder = Buffer.byteLength(rFolder.body, 'utf8');
      assert.equal(rFolder.statusCode, 200);
      assert.ok(bFolder < 65_536, `GET /api/folders/505 exceeded 65 KiB: ${bFolder} B`);
      const jFolder = rFolder.json().folder;
      assert.deepEqual(['items' in jFolder, jFolder.source_cluster_id, jFolder.header_counts.keyword_count], [false, 77, 500]);
      assert.ok((jFolder.keywords_preview || []).length <= 3);

      const rCx = await app.inject({ method: 'GET', url: '/api/folders/505/crossover?limit=50', headers: AUTH_HDR });
      const bCx = Buffer.byteLength(rCx.body, 'utf8');
      assert.equal(rCx.statusCode, 200);
      assert.ok(bCx < 65_536, `GET /api/folders/505/crossover exceeded 65 KiB: ${bCx} B`);
      const cxBody = rCx.json().crossover || rCx.json();
      const cxPins = cxBody?.all_pins ?? [];
      assert.equal(cxPins.length, 50, 'Primary all_pins must retain all 50 rows on lean wire projection');
      assert.equal('seasonality' in cxBody, false, 'Retired seasonality must be omitted from /crossover wire');
      assert.equal('keyword_counts' in (cxBody.summary || {}), false, 'Decoupled keyword_counts must be omitted from /crossover summary');

      const rSlim = await app.inject({ method: 'GET', url: '/api/folders/505/keywords?fields=slim', headers: AUTH_HDR });
      const bSlim = Buffer.byteLength(rSlim.body, 'utf8');
      assert.equal(rSlim.statusCode, 200);
      assert.ok(bSlim < 65_536, `GET /api/folders/505/keywords?fields=slim exceeded 65 KiB: ${bSlim} B`);
      assert.equal(rSlim.json().keywords.length, 500);

      const rCluster = await app.inject({ method: 'GET', url: '/api/newborn/clusters/77?limit=50', headers: AUTH_HDR });
      const bCluster = Buffer.byteLength(rCluster.body, 'utf8');
      assert.equal(rCluster.statusCode, 200);
      assert.ok(bCluster < 65_536, `GET /api/newborn/clusters/77 exceeded 65 KiB: ${bCluster} B`);
      const jCluster = rCluster.json().cluster;
      assert.deepEqual([jCluster.keywords.length, jCluster.pagination.total, jCluster.pagination.has_more], [50, 500, true]);
    } finally { await app.close(); }

    // Strict UTC Acorn AST Gate Verification
    const parse = (src) => acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
    const badSrc = ["const a = new Date().toLocaleDateString('en-US');", 'const d = new Date(ts); const b = d.toLocaleTimeString();', "const c = new Date().toLocaleString('en-US', { month: 'short' });"].join('\n');
    const badViolations = inspectRuntimeStrictUtcHygieneForTest(parse(badSrc), 'src/ui/test-bad.mjs', { code: badSrc });
    assert.equal(badViolations.length, 3, `Expected 3 strict-UTC violations, got: ${badViolations.join('; ')}`);
    const goodSrc = ["const ok1 = new Date().toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });", "const ok2 = new Date().toLocaleTimeString('en-US', { timeZone: 'UTC' });", "const ok3 = (50000).toLocaleString('en-US');", "const n = Number(v); const ok4 = n.toLocaleString('en-US');"].join('\n');
    assert.deepEqual(inspectRuntimeStrictUtcHygieneForTest(parse(goodSrc), 'src/ui/test-good.mjs', { code: goodSrc }), [], 'UTC-pinned Date & Number.toLocaleString must pass');
  });
});
