/**
 * tests/132-batch1-mega-cluster-stage0-work-items-resume.test.mjs
 *
 * Batch 1 Mega-Cluster (353-kw) Stress & Contract Suite:
 * 1. Stage-0 DB-first taxonomy hydration (`353 -> 4` live InterestResource calls, 1 batch SQL, write-back)
 * 2. Global seed subtraction, pivot dedup across 20 shards, `< 2 KB` compact matrix, cookie-aware shard cap,
 *    and `keyword_sharded` full `covered_search_queries` parity
 * 3. Deadlock-free concurrent board claims (`ORDER BY r.item_key ASC ON CONFLICT DO NOTHING RETURNING item_key`
 *    + `40P01` retry)
 * 4. `partial_timeout` completed-only cadence advancement (never poisoning pending `newborn_empty_cycles`),
 *    atomic `'partial' -> 'queued'` auto-resume (`POST /api/newborn/runs/:id/resume`), GH dispatch failure
 *    rollback, cap `resume_attempt >= 3`, and WS1/WS2 isolation
 * 5. Live `LEFT JOIN LATERAL` `enriched_count` & `verified_count` parity in `listNewbornKeywordClusters`
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { hydrateStage0TaxonomyBatch } from '../src/modules/newborn/stage0-taxonomy-hydrator.mjs';
import { planAndPersistStage0WorkItems } from '../src/modules/newborn/stage0-pivot-planner.mjs';
import { applyCookieAwareShardCap } from '../src/modules/newborn/fleet-work-unit-builders.mjs';
import { planNewbornFleetShards, resolveShardAssignmentForWorker } from '../src/modules/newborn/fleet-work-units.mjs';
import { claimBoardsBatch, resolveCanonicalBoardWorkKey } from '../src/modules/newborn/work-items-repo.mjs';
import { resumePartialNewbornRun, MAX_NEWBORN_RESUME_ATTEMPTS } from '../src/modules/newborn/run-resume-service.mjs';
import { listNewbornKeywordClusters } from '../src/modules/newborn/cluster-builder-phase2.mjs';
import { runNewbornFleetDispatch } from '../scripts/lib/newborn-fleet-dispatch.mjs';
import { consolidateNewbornDbRun } from '../scripts/lib/newborn-fleet-consolidate-helpers.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp, withMockedGlobalFetch } from './helpers/mock-harness.mjs';

const GH_ENV = { GITHUB_PAT: 'ghp_batch1_test_token_1234', GITHUB_REPOSITORY: 'owner/pae', GITHUB_REF: 'main' };
const AUTH = (wid = 1) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });
const unwrapJsonVal = (v) => {
  const raw = v && typeof v === 'object' && 'value' in v ? v.value : v;
  if (typeof raw === 'string' && (raw.trim().startsWith('[') || raw.trim().startsWith('{'))) {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  return raw;
};

describe('132. Batch 1 — Synthetic 353-Keyword Mega-Cluster, Stage-0, Work-Items & Auto-Resume', () => {
  it('1. Stage-0 DB-first taxonomy hydration resolves 349 cached slugs in 1 batch SQL, live-fetches only 4 missing, and writes back', async () => {
    const kws353 = Array.from({ length: 353 }, (_, i) => `boho living room idea ${String(i + 1).padStart(3, '0')}`);
    const nowMs = Date.parse('2026-12-20T12:00:00Z');
    const futureIso = new Date(nowMs + 30 * 86_400_000).toISOString();
    const expiredIso = new Date(nowMs - 86_400_000).toISOString();

    let batchSelects = 0;
    const writtenBackSlugs = [];
    const taxSql = createMockSql((q, vals) => {
      if (/FROM pinterest_interest_taxonomy/i.test(q) && /slug = ANY/i.test(q)) {
        batchSelects += 1;
        const requested = vals.find(Array.isArray) || [];
        // 349 fresh cached rows, 2 expired rows, 2 completely absent rows -> 4 live fetches total
        return requested.slice(0, 351).map((slug, idx) => ({
          slug,
          mapped: true,
          interest_id: String(910000000001 + idx),
          name: slug.replace(/-/g, ' '),
          url_name: slug,
          canonical_url: `https://www.pinterest.com/ideas/${slug}/${910000000001 + idx}/`,
          search_volume: 10_000 + idx,
          ideas_pivots: [{ label: `shared pivot ${idx % 12}`, full_name: `shared pivot ${idx % 12}`, url: `/ideas/shared-pivot-${idx % 12}/${920000 + (idx % 12)}/`, id: String(920000 + (idx % 12)) }],
          related_interests: [],
          expires_at: idx < 349 ? futureIso : expiredIso
        }));
      }
      if (/INSERT INTO pinterest_interest_taxonomy/i.test(q)) {
        const rows = vals.map(unwrapJsonVal).find(Array.isArray) || [];
        for (const r of rows) if (r?.slug) writtenBackSlugs.push(r.slug);
        return rows.map((r) => ({ slug: r.slug }));
      }
      return [];
    });

    const liveFetches = [];
    const router = {
      requestJson: async (url, opts) => {
        liveFetches.push({ url: String(url), zone: opts?.zone });
        assert.equal(opts?.zone, 'ZERO_COOKIE', 'Stage-0 InterestResource hydration must remain strictly ZERO_COOKIE');
        const dataParam = JSON.parse(new URL(String(url)).searchParams.get('data') || '{}');
        const slug = dataParam?.options?.interest || 'unknown';
        return {
          ok: true,
          status: 200,
          data: {
            resource_response: {
              data: {
                id: '999888777666',
                name: slug.replace(/-/g, ' '),
                url_name: slug,
                internal_search_count: 25000,
                ideas_klp_pivots: [{ pivot_display_text: 'Fresh Pivot', pivot_full_name: `fresh pivot for ${slug}`, pivot_url: `/ideas/fresh-pivot/999888/` }]
              }
            }
          }
        };
      }
    };

    const res = await hydrateStage0TaxonomyBatch(taxSql, kws353, { country: 'US', router, nowMs });
    assert.equal(batchSelects, 1, 'Stage-0 must resolve all 353 slugs in strictly 1 batch SQL query');
    assert.deepEqual(
      [res.dbHitCount, res.missingCount, res.liveFetchedCount, res.persistedCount, liveFetches.length],
      [349, 4, 4, 4, 4],
      '353 keywords with 349 fresh cached rows must perform strictly 4 live InterestResource calls and persist all 4'
    );
    assert.equal(writtenBackSlugs.length, 4, 'All 4 missing/expired slugs must be written back to pinterest_interest_taxonomy');
    assert.equal(res.taxonomyBySlug.size, 353);
  });

  it('2. Stage-0 globally subtracts seeds, dedups pivots across 20 shards, caps shards by cookie pool, emits < 2 KB compact matrix & full covered_search_queries', async () => {
    const kws353 = Array.from({ length: 353 }, (_, i) => `mega cluster term ${String(i + 1).padStart(3, '0')}`);
    const seedSet = new Set(kws353);
    const futureIso = new Date(Date.now() + 30 * 86_400_000).toISOString();
    const persistedItems = [];

    const stage0Sql = createMockSql((q, vals) => {
      if (/FROM newborn_run_work_items/i.test(q) && /total_work_items/i.test(q)) {
        return [{ total_work_items: 0, pending_work_items: 0, completed_work_items: 0, completed_keywords_count: 0, pending_keywords_count: 0, completed_pivots_count: 0, pending_pivots_count: 0, completed_keywords: [] }];
      }
      if (/FROM pinterest_interest_taxonomy/i.test(q) && /slug = ANY/i.test(q)) {
        const slugs = vals.find(Array.isArray) || [];
        return slugs.map((slug, idx) => ({
          slug,
          mapped: true,
          interest_id: String(910000000001 + idx),
          name: slug.replace(/-/g, ' '),
          url_name: slug,
          search_volume: 5000,
          // Deliberately include: (a) a pivot matching another seed in kws353, (b) shared duplicate pivot across seeds, (c) unique pivot
          ideas_pivots: [
            { label: kws353[(idx + 1) % kws353.length], full_name: kws353[(idx + 1) % kws353.length], url: '/ideas/seed-dup/930001/', id: '930001' },
            { label: `shared global pivot ${idx % 10}`, full_name: `shared global pivot ${idx % 10}`, url: `/ideas/shared-${idx % 10}/9400${idx % 10}/`, id: String(940000 + (idx % 10)) },
            { label: `unique pivot ${idx % 25}`, full_name: `unique pivot ${idx % 25}`, url: `/ideas/uniq-${idx % 25}/9500${idx % 25}/`, id: String(950000 + (idx % 25)) }
          ],
          related_interests: [],
          expires_at: futureIso
        }));
      }
      if (/INSERT INTO newborn_run_work_items/i.test(q)) {
        const rows = vals.map(unwrapJsonVal).find(Array.isArray) || [];
        persistedItems.push(...rows);
        return rows.map((r) => ({ item_kind: r.item_kind, item_key: r.item_key, shard_index: r.shard_index }));
      }
      return [];
    });

    // Cookie-aware shard cap: 2 healthy cookies * 4 shards/cookie = 8; 5 * 4 = 20; Pure Guest bypasses cap -> 20
    assert.deepEqual([
      applyCookieAwareShardCap({ plannedShards: 20, workspaceSettings: { healthy_count: 2, auth_max_concurrent_shards_per_cookie: 4, guest_only_discovery: false } }),
      applyCookieAwareShardCap({ plannedShards: 20, workspaceSettings: { healthy_count: 5, auth_max_concurrent_shards_per_cookie: 4, guest_only_discovery: false } }),
      applyCookieAwareShardCap({ plannedShards: 20, workspaceSettings: { healthy_count: 1, auth_max_concurrent_shards_per_cookie: 2, guest_only_discovery: true } })
    ], [8, 20, 20]);

    const planRes = await planAndPersistStage0WorkItems(stage0Sql, {
      runId: 777,
      workspaceId: 1,
      keywords: kws353,
      workspaceSettings: { healthy_count: 5, auth_max_concurrent_shards_per_cookie: 4, guest_only_discovery: false },
      requestedShards: 20,
      maxShards: 20
    });

    const kwItems = persistedItems.filter((x) => x.item_kind === 'keyword');
    const pivotItems = persistedItems.filter((x) => x.item_kind === 'pivot');
    const pivotKeys = pivotItems.map((x) => x.item_key);
    assert.deepEqual([planRes.effectiveShards, kwItems.length, planRes.dbHitCount, planRes.liveFetchedCount], [20, 353, 353, 0]);
    assert.equal(new Set(pivotKeys).size, pivotKeys.length, '0 duplicate pivots allowed across all 20 shards');
    assert.equal(pivotKeys.some((k) => seedSet.has(k)), false, 'Global seed subtraction must exclude every pivot matching any of the 353 seeds');
    assert.equal(pivotKeys.length, 35, 'Expected strictly 10 shared + 25 unique deduplicated pivots (35 total)');

    // Compact < 2 KB GHA matrix emitted by runNewbornFleetDispatch for db_run mode on 353 keywords
    const dispatchSql = createMockSql((q, vals) => {
      if (/FROM newborn_runs/i.test(q) && /WHERE id =/i.test(q)) {
        return [{ id: 777, workspace_id: 1, run_type: 'discovery', status: 'queued', selected_keywords: kws353, seed_queries: kws353, config_snapshot: {}, shards_total: 20, telemetry: {} }];
      }
      if (/FROM workspace_settings/i.test(q)) {
        return [{ workspace_id: 1, guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: 4, execution_mode: 'fleet', extraction_targets: {}, pin_graph_rules: {} }];
      }
      if (/FROM workspace_cookie_pool/i.test(q)) {
        return Array.from({ length: 5 }, (_, i) => ({ id: i + 1, workspace_id: 1, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null }));
      }
      if (/FROM newborn_run_work_items/i.test(q) && /total_work_items/i.test(q)) {
        return [{ total_work_items: 0, pending_work_items: 0, completed_work_items: 0, completed_keywords_count: 0, pending_keywords_count: 0, completed_pivots_count: 0, pending_pivots_count: 0, completed_keywords: [] }];
      }
      if (/FROM pinterest_interest_taxonomy/i.test(q)) {
        return (vals.find(Array.isArray) || []).map((slug, idx) => ({ slug, mapped: true, interest_id: String(910001 + idx), name: slug, url_name: slug, ideas_pivots: [], related_interests: [], expires_at: futureIso }));
      }
      if (/UPDATE newborn_runs/i.test(q)) return [{ id: 777 }];
      return [];
    });
    const dispatched = await runNewbornFleetDispatch({ sql: dispatchSql, parsedArgs: { targetMode: 'db_run', runId: 777, workspaceId: 1 }, env: GH_ENV });
    assert.equal(dispatched.taskCount, 16, 'Interactive mega-cluster (>=200 keywords) caps at 16 shards under lane budget');
    const matrixJson = JSON.stringify(dispatched.matrixTasks);
    assert.ok(Buffer.byteLength(matrixJson, 'utf8') < 2048, `Compact GHA matrix must be < 2 KB (got ${Buffer.byteLength(matrixJson, 'utf8')} B)`);
    assert.deepEqual(Object.keys(dispatched.matrixTasks[0]).sort(), ['run_id', 'worker_index', 'worker_total']);

    // keyword_sharded full covered_search_queries parity across every shard
    const kwPlan = planNewbornFleetShards({ keywords: kws353, requestedShards: 20, maxShards: 20 });
    assert.equal(kwPlan.strategy, 'keyword_sharded');
    const shard7 = resolveShardAssignmentForWorker(kwPlan, 7, 20);
    assert.equal(shard7.workerSettingsOverrides?.discovery?.covered_search_queries?.length, 353, 'Every keyword_sharded worker must receive all 353 covered_search_queries');
  });

  it('3. claimBoardsBatch enforces monotonic ORDER BY r.item_key ASC, ON CONFLICT DO NOTHING RETURNING item_key, 40P01 deadlock retry, and 0 duplicates across 20 concurrent shards', async () => {
    const claimedSet = new Set();
    let injectedDeadlock = false;
    const seenOrderChecks = [];
    const claimSql = createMockSql((q, vals) => {
      if (/INSERT INTO newborn_run_work_items/i.test(q)) {
        assert.match(q, /ORDER BY r\.item_key ASC/i);
        assert.match(q, /ON CONFLICT \(run_id, item_kind, item_key\) DO NOTHING/i);
        assert.match(q, /RETURNING item_key/i);
        const shardIdx = Number(vals[2]);
        if (shardIdx === 3 && !injectedDeadlock) {
          injectedDeadlock = true;
          throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
        }
        const rows = vals.map(unwrapJsonVal).find(Array.isArray) || [];
        const keys = rows.map((r) => r.item_key);
        const sortedCopy = keys.slice().sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));
        seenOrderChecks.push(keys.join(',') === sortedCopy.join(','));
        const won = [];
        for (const k of keys) {
          if (!claimedSet.has(k)) {
            claimedSet.add(k);
            won.push({ item_key: k });
          }
        }
        return won;
      }
      return [];
    });

    const sharedBoards = [
      { board_id: 'b_900', name: 'Z Board' },
      { board_id: 'b_100', name: 'A Board' },
      { board_id: 'b_500', name: 'M Board' },
      { clean_path: '/chef/Cozy-Kitchen/' },
      { board_id: 'b_200', name: 'B Board' }
    ];
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, shardIndex) => claimBoardsBatch(claimSql, {
        runId: 888,
        workspaceId: 1,
        shardIndex,
        // Reverse order on odd shards to prove deterministic ASC sorting before INSERT
        boards: shardIndex % 2 === 1 ? sharedBoards.slice().reverse() : sharedBoards
      }))
    );
    const allWon = results.flatMap((r) => Array.from(r.claimedKeys));
    assert.equal(injectedDeadlock, true, 'Deadlock retry path (40P01) must have executed');
    assert.equal(allWon.length, 5, 'Strictly 5 distinct boards claimed across 20 concurrent shards');
    assert.equal(new Set(allWon).size, 5, '0 duplicate board claims permitted');
    assert.ok(seenOrderChecks.every(Boolean), 'Every batch payload must be sorted monotonically ASC by item_key');
    assert.equal(resolveCanonicalBoardWorkKey({ clean_path: '/Chef/Cozy-Kitchen/' }), 'path:/chef/cozy-kitchen');
  });

  it('4. partial_timeout advances cadence strictly for completed keywords & POST /api/newborn/runs/:id/resume enforces atomic transition, rollback, cap>=3 & WS isolation', async () => {
    const nowMs = Date.parse('2026-12-20T18:00:00Z');
    const completedKws = ['completed kw alpha', 'completed kw beta'];
    const pendingKws = ['unhunted kw gamma', 'unhunted kw delta'];
    const cadenceUpdatedRows = [];
    const resumeFetches = [];

    const consSql = createMockSql((q, vals) => {
      if (/FROM newborn_runs/i.test(q) && /WHERE id =/i.test(q)) {
        return [{
          id: 901, workspace_id: 1, folder_id: 15, run_type: 'discovery', status: 'running',
          shards_total: 2, shards_completed: 2, shards_failed: 0,
          selected_keywords: [...completedKws, ...pendingKws], seed_queries: [...completedKws, ...pendingKws],
          surfaces_used: ['pin_serp_capsules'],
          telemetry: {
            resume_attempt: 0,
            shards: {
              '0': { status: 'completed', scrolled_pins: 100, keywords_completed: 2, keywords_remaining: 0 },
              '1': { status: 'partial_timeout', stop_reason: 'worker_wall_clock_budget', scrolled_pins: 10, keywords_completed: 0, keywords_remaining: 2 }
            }
          }
        }];
      }
      if (/FROM newborn_run_candidates/i.test(q) && /verified_winners/i.test(q)) {
        return [{ verified_winners: 3, golden_pins_count: 1, rookie_creators_count: 0, db_net_new_pins: 1 }];
      }
      if (/FROM newborn_run_work_items/i.test(q)) {
        return [{
          total_work_items: 4, pending_work_items: 2, completed_work_items: 2,
          completed_keywords_count: 2, pending_keywords_count: 2,
          completed_pivots_count: 0, pending_pivots_count: 0,
          completed_keywords: completedKws
        }];
      }
      if (/FROM UNNEST\(/i.test(q) && /net_new_pins/i.test(q)) {
        return [{ kw: 'completed kw alpha', net_new_count: 1 }];
      }
      if (/FROM keyword_folder_items kfi/i.test(q) && /newborn_empty_cycles/i.test(q)) {
        const queried = vals.find(Array.isArray) || [];
        assert.deepEqual(queried, completedKws, 'Cadence store must query ONLY status=completed keywords (never pending/un-hunted keywords)');
        return [
          { id: 1, folder_id: 15, keyword_id: 101, keyword: 'completed kw alpha', newborn_empty_cycles: 1, newborn_cadence_days: 10, newborn_crawl_enabled: true },
          { id: 2, folder_id: 15, keyword_id: 102, keyword: 'completed kw beta', newborn_empty_cycles: 1, newborn_cadence_days: 10, newborn_crawl_enabled: true }
        ];
      }
      if (/UPDATE keyword_folder_items kfi/i.test(q)) {
        const rows = vals.map(unwrapJsonVal).find(Array.isArray) || [];
        cadenceUpdatedRows.push(...rows);
        return [];
      }
      return [];
    });

    const consOut = await consolidateNewbornDbRun(consSql, {
      runId: 901,
      requestedWid: 1,
      nowMs,
      env: { APP_PUBLIC_URL: 'https://pae.example.com', API_SECRET_KEY: TEST_API_KEY },
      fetchImpl: async (url, opts) => {
        resumeFetches.push({ url: String(url), method: opts?.method, headers: opts?.headers });
        return new Response(JSON.stringify({ success: true, resumed: true }), { status: 202 });
      }
    });
    assert.equal(consOut.consolidatedRun.status, 'partial');
    assert.equal(cadenceUpdatedRows.length, 2, 'Strictly 2 completed keywords advanced in cadence-store');
    // Completed kw with net_new=1 resets empty_cycles->0; completed kw with 0 on partial preserves empty_cycles=1 (no poisoning!)
    assert.deepEqual(cadenceUpdatedRows.map((r) => [r.keyword_id, r.empty_cycles]), [[101, 0], [102, 1]]);
    assert.equal(resumeFetches.length, 1, 'Auto-resume must fire POST /api/newborn/runs/:id/resume once status=partial committed');
    assert.match(resumeFetches[0].url, /\/api\/newborn\/runs\/901\/resume$/);

    // Atomic POST /api/newborn/runs/:id/resume — happy path, GH dispatch rollback, cap >= 3, WS1/WS2 isolation
    let runState = {
      id: 901, workspace_id: 1, folder_id: 15, cluster_id: null, status: 'partial', cancel_requested_at: null,
      shards_total: 20, shards_completed: 12, shards_failed: 0, progress_stage: 'partial',
      progress_detail: 'Paused', progress_pct: 100, completed_at: '2026-12-20T18:00:00Z',
      started_at: '2026-12-20T16:00:00Z', telemetry: { resume_attempt: 0, shards: { '0': { status: 'completed' } } }
    };
    const resumeSql = createMockSql((q, vals) => {
      if (/FROM workspaces\b/i.test(q)) return [{ id: 1, name: 'WS1', is_default: true }, { id: 2, name: 'WS2', is_default: false }];
      if (/FROM newborn_runs/i.test(q) && /FOR UPDATE/i.test(q)) {
        const reqId = Number(vals[0]);
        const reqWid = vals[1] == null ? null : Number(vals[1]);
        if (reqId !== runState.id || (reqWid !== null && reqWid !== runState.workspace_id)) return [];
        return [{ ...runState }];
      }
      if (/FROM keyword_folders/i.test(q)) return [{ id: 15, newborn_crawl_enabled: true, metadata: {} }];
      if (/FROM newborn_run_work_items/i.test(q)) return [{ pending_count: 173 }];
      if (/UPDATE newborn_runs/i.test(q) && /SET\s+status = 'partial'/i.test(q)) {
        const rbTel = unwrapJsonVal(vals[7]);
        runState = { ...runState, status: 'partial', shards_completed: Number(vals[3]), shards_failed: Number(vals[4]), completed_at: vals[5], telemetry: rbTel };
        return [];
      }
      if (/UPDATE newborn_runs/i.test(q) && /SET\s+status = 'queued'/i.test(q)) {
        const nextTel = unwrapJsonVal(vals[1]);
        runState = { ...runState, status: 'queued', shards_completed: 0, shards_failed: 0, completed_at: null, telemetry: nextTel };
        return [{ ...runState }];
      }
      return [];
    });

    const app = makeTestApp({ sql: resumeSql, env: GH_ENV });
    try {
      // WS2 cannot resume WS1 run
      const ws2Deny = await app.inject({ method: 'POST', url: '/api/newborn/runs/901/resume', headers: AUTH(2), payload: {} });
      assert.equal(ws2Deny.statusCode, 404, 'WS2 must not see or resume a WS1 run');

      // GH dispatch failure rolls back 'queued' -> 'partial' restoring attempt=0 & shards_completed=12
      await withMockedGlobalFetch(async () => new Response('GH unavailable', { status: 502 }), async () => {
        const failRes = await app.inject({ method: 'POST', url: '/api/newborn/runs/901/resume', headers: AUTH(1), payload: {} });
        assert.equal(failRes.statusCode, 502);
        assert.equal(failRes.json().rolled_back_to_partial, true);
        assert.deepEqual([runState.status, runState.shards_completed, runState.telemetry.resume_attempt], ['partial', 12, 0]);
      });

      // Happy path transitions 'partial' -> 'queued' and increments resume_attempt to 1
      await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
        const okRes = await app.inject({ method: 'POST', url: '/api/newborn/runs/901/resume', headers: AUTH(1), payload: {} });
        assert.equal(okRes.statusCode, 202, okRes.body);
        assert.deepEqual([okRes.json().resumed, okRes.json().status, okRes.json().resume_attempt, runState.status], [true, 'queued', 1, 'queued']);
      });

      // Cap at resume_attempt >= MAX_NEWBORN_RESUME_ATTEMPTS (3)
      runState = { ...runState, status: 'partial', telemetry: { resume_attempt: MAX_NEWBORN_RESUME_ATTEMPTS } };
      const capRes = await resumePartialNewbornRun(resumeSql, 901, { workspaceId: 1, env: GH_ENV });
      assert.deepEqual([capRes.ok, capRes.status, capRes.error], [false, 409, 'RESUME_ATTEMPT_LIMIT_REACHED']);
    } finally {
      await app.close();
    }
  });

  it('5. listNewbornKeywordClusters computes live LEFT JOIN LATERAL enriched_count & verified_count eliminating 22 vs 349 drift', async () => {
    const clusterSql = createMockSql((q) => {
      if (/FROM newborn_keyword_clusters nkc/i.test(q)) {
        assert.match(q, /LEFT JOIN LATERAL/i, 'listNewbornKeywordClusters must compute live counts via LEFT JOIN LATERAL');
        assert.match(q, /FROM newborn_cluster_keywords nck/i);
        assert.match(q, /LEFT JOIN pinterest_interest_taxonomy pit\b/i);
        assert.match(q, /LEFT JOIN pinterest_interest_taxonomy pit_us\b/i);
        return [{
          id: 42, workspace_id: 1, folder_id: 10, seed_keyword: 'boho living room', country: 'US',
          l1_interest: 'home-decor', include_terms: [], exclude_terms: [],
          keyword_count: 353, enriched_count: 349, verified_count: 349,
          status: 'ready', last_run_id: 901, metadata: {}, created_at: '2026-12-20T00:00:00Z', updated_at: '2026-12-20T12:00:00Z'
        }];
      }
      return [];
    });
    const list = await listNewbornKeywordClusters(clusterSql, { workspaceId: 1, limit: 20 });
    assert.equal(list.length, 1);
    assert.deepEqual([list[0].keyword_count, list[0].enriched_count, list[0].verified_count], [353, 349, 349]);
  });
});
