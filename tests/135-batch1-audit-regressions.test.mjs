/**
 * tests/135-batch1-audit-regressions.test.mjs
 *
 * Adversarial Audit Regression Suite (#13 / #17 / #18 / #19 / #20):
 * 1. P1 #1 + P2: Hoisted Phase-1A SERP `poolSession` multi-cookie failover (`401` -> backup cookie),
 *    explicit caller cookie override suppressing `poolSession`, and non-vault `cookieSource: 'override'`
 * 2. P1 #2: 1-kw / 4-shard `multi_dimensional` Stage-0 pivot execution (`0` redundant `InterestResource`),
 *    deferred keyword completion across sibling shards, `partial_timeout` -> `'partial'` + 0 cadence +
 *    auto-resume -> `work_items_resumed` consuming pending `shardWork`, plus clean 4/4 finalization
 * 3. P1 #3 + P2: `POST /api/workspaces/cookie/test { test_all: true }` decrypt-failed surfacing +
 *    `/settings` error toast (no false-green), and single-cookie expired probe preserving healthy sibling
 * 4. P1 #4: Fatal PG `42703` on cookie write routes rethrows HTTP `500` (never swallowed as `400`)
 * 5. P2 SQL: `listNewbornKeywordClusters` `WITH paged AS` before `LEFT JOIN LATERAL` &
 *    `linkKeywordExpansionsOnIntakeTx` explicit `FOR UPDATE OF ke`
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { encryptSecret, buildWorkspaceCookieAad } from '../src/lib/secret-crypto.mjs';
import { createShardWorkspaceContextCache } from '../src/modules/keywords/serp-crawler-shard-ctx.mjs';
import { crawlKeywordSERP } from '../src/modules/keywords/serp-crawler.mjs';
import { executeIntakeSerpAndFleetDispatch } from '../src/modules/keywords/intake-dispatch.mjs';
import { linkKeywordExpansionsOnIntakeTx } from '../src/modules/keywords/intake-folder-tx.mjs';
import { planAndPersistStage0WorkItems } from '../src/modules/newborn/stage0-pivot-planner.mjs';
import { listNewbornKeywordClusters } from '../src/modules/newborn/cluster-builder-phase2.mjs';
import { runPhase1ASerpHarvestForKeyword } from '../scripts/lib/keyword-velocity-db.mjs';
import { runNewbornFleetDispatch } from '../scripts/lib/newborn-fleet-dispatch.mjs';
import { runNewbornFleetWorker } from '../scripts/lib/newborn-fleet-worker.mjs';
import { consolidateNewbornDbRun } from '../scripts/lib/newborn-fleet-consolidate-helpers.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';
import {
  TEST_API_KEY,
  TEST_ENCRYPTION_KEY_HEX,
  createMockSql,
  makeTestApp,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';

const WRONG_KEY_HEX = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
const AUTH = (wid = 1) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });
const okJson = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const unwrapJson = (v) => {
  const raw = v && typeof v === 'object' && 'value' in v ? v.value : v;
  if (typeof raw === 'string' && (raw.trim().startsWith('[') || raw.trim().startsWith('{'))) {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  return raw;
};

describe('135. Batch 1 — Adversarial Audit Regressions (P1 #1..#4 & P2)', () => {
  it('1. P1 #1 + P2: Phase-1A hoisted poolSession fails over across cookies on 401 while explicit overrides suppress poolSession & tag cookieSource=override', async () => {
    const raw10 = '_pinterest_sess=poolCookieTen_abcdef12345; _auth=1';
    const raw20 = '_pinterest_sess=poolCookieTwenty_xyz98765; _auth=1';
    const rawOv = '_pinterest_sess=callerOverride_5556667778; _auth=1';
    const enc10 = encryptSecret(raw10, { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
    const enc20 = encryptSecret(raw20, { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
    const expiredIds = [];
    const flushedIds = [];

    const serpSql = createMockSql((q, vals) => {
      if (/FROM workspace_cookie_pool/i.test(q) && /SELECT/i.test(q)) {
        return [
          { id: 10, workspace_id: 1, label: 'C10', cookie_enc: enc10, is_enabled: true, cookie_health: expiredIds.includes(10) ? 'expired' : 'valid', auth_cooldown_until: null, auth_daily_date: '2026-12-20', auth_daily_requests: 0 },
          { id: 20, workspace_id: 1, label: 'C20', cookie_enc: enc20, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null, auth_daily_date: '2026-12-20', auth_daily_requests: 0 }
        ];
      }
      if (/UPDATE workspace_cookie_pool[\s\S]*cookie_health = 'expired'/i.test(q)) { expiredIds.push(Number(vals[1])); return []; }
      if (/UPDATE workspace_cookie_pool[\s\S]*auth_daily_requests =/i.test(q)) { flushedIds.push(Number(vals[2])); return []; }
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 5, guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: 4, execution_mode: 'fleet', extraction_targets: {}, pin_graph_rules: {} }];
      if (/FROM tracked_keywords tk/i.test(q)) return [{ id: 55, keyword: 'linen lamp', category: 'Home', target_pin_count: 5, has_any_campaign_folder: true, metadata: {} }];
      if (/crawl_lease_token/i.test(q)) return [{ id: 55 }];
      return [];
    });

    const samplePins = Array.from({ length: 6 }, (_, i) => ({
      id: String(950000000001 + i), type: 'pin', title: `Linen Lamp ${i + 1}`,
      images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/cc/${String(i).padStart(32, 'a')}.jpg` } }
    }));
    const sentCookies = [];
    const shardContextCache = createShardWorkspaceContextCache(serpSql, { env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }, shardIndex: 0 });
    await withMockedGlobalFetch(async (_url, init) => {
      const ck = String(init?.headers?.Cookie || init?.headers?.cookie || '');
      sentCookies.push(ck);
      if (ck.includes('poolCookieTen_abcdef12345')) return new Response('expired', { status: 401 });
      return okJson({ resource_response: { data: { results: samplePins }, bookmark: '-end-' } });
    }, async () => {
      const res = await runPhase1ASerpHarvestForKeyword(serpSql, 55, {
        explicitWorkspaceId: 1,
        explicitMaxSerpPins: 5,
        shardContextCache,
        crawlFn: crawlKeywordSERP
      });
      await shardContextCache.flushAll();
      assert.equal(res.crawlRes.success, true, `Expected crawl success, got ${JSON.stringify(res.crawlRes)}`);
      assert.ok(sentCookies.some((c) => c.includes('poolCookieTen_abcdef12345')), 'Primary cookie #10 must be attempted first');
      assert.ok(sentCookies.some((c) => c.includes('poolCookieTwenty_xyz98765')), 'Hoisted poolSession must fail over to backup cookie #20 on 401');
      assert.deepEqual(expiredIds, [10], 'Strictly failed cookie #10 must be marked expired');
      assert.deepEqual(flushedIds, [20], 'HOT telemetry flush must target surviving backup cookie #20');
    });

    // Explicit caller cookie override suppresses hoisted poolSession (0 failover even when COOKIE_ENCRYPTION_KEY is set)
    const ovCookies = [];
    const prevKey = process.env.COOKIE_ENCRYPTION_KEY;
    process.env.COOKIE_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY_HEX;
    try {
      await withMockedGlobalFetch(async (_url, init) => {
        const ck = String(init?.headers?.Cookie || init?.headers?.cookie || '');
        ovCookies.push(ck);
        return ck ? new Response('expired', { status: 401 }) : okJson({ resource_response: { data: { results: samplePins }, bookmark: '-end-' } });
      }, async () => {
        await runPhase1ASerpHarvestForKeyword(serpSql, 55, {
          explicitWorkspaceId: 1,
          explicitMaxSerpPins: 5,
          resolveWorkspaceCookie: false,
          cookie: rawOv,
          shardContextCache,
          crawlFn: crawlKeywordSERP
        });
        assert.ok(ovCookies.some((c) => c.includes('callerOverride_5556667778')), 'Explicit override cookie must be used');
        assert.equal(ovCookies.some((c) => c.includes('poolCookieTen_abcdef12345') || c.includes('poolCookieTwenty_xyz98765')), false, 'Explicit caller override must suppress poolSession and local pool fallback');
      });
    } finally {
      if (prevKey === undefined) delete process.env.COOKIE_ENCRYPTION_KEY;
      else process.env.COOKIE_ENCRYPTION_KEY = prevKey;
    }

    // P2: executeIntakeSerpAndFleetDispatch with options.cookie passes cookieSource='override' (0 cookie_enc pool loads)
    let poolEncLoadsOnOverride = 0;
    const intakeCookies = [];
    const intakeSql = createMockSql((q) => {
      if (/FROM workspace_cookie_pool/i.test(q) && /cookie_enc/i.test(q)) {
        poolEncLoadsOnOverride += 1;
        return [{ id: 10, workspace_id: 1, label: 'C10', cookie_enc: enc10, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null }];
      }
      if (/FROM tracked_keywords tk/i.test(q)) return [{ id: 55, keyword: 'linen lamp', category: 'Home', target_pin_count: 5, has_any_campaign_folder: true, metadata: {} }];
      if (/crawl_lease_token/i.test(q)) return [{ id: 55 }];
      return [];
    });
    await withMockedGlobalFetch(async (_url, init) => {
      const ck = String(init?.headers?.Cookie || init?.headers?.cookie || '');
      intakeCookies.push(ck);
      return okJson({ resource_response: { data: { results: samplePins }, bookmark: '-end-' } });
    }, async () => {
      await executeIntakeSerpAndFleetDispatch(intakeSql, {
        wid: 1, folderId: 10, folderRow: { id: 10, serp_crawl_enabled: true, metadata: {} },
        effectiveSerpTopN: 5, workspaceSettings: { workspace_id: 1, execution_mode: 'direct', extraction_targets: {}, pin_graph_rules: {} },
        settingsBundle: { wsSettings: { workspace_id: 1, execution_mode: 'direct' }, resolvedCookie: { rawCookie: '', hasCookie: false } },
        registeredKeywords: [{ id: 55, keyword: 'linen lamp' }],
        effectiveMode: 'direct', runExpansion: false, runSerp: true, runNewborn: false,
        capsuleMode: 'smart_compound', folderMetaPaused: false, options: { cookie: rawOv, skip_top_enrich: true, env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } }
      });
      assert.equal(poolEncLoadsOnOverride, 0, 'Explicit options.cookie override in intake-dispatch must perform 0 cookie_enc pool loads');
      assert.ok(intakeCookies.some((c) => c.includes('callerOverride_5556667778')), 'Explicit options.cookie must be sent on direct SERP pass');
      assert.equal(intakeCookies.some((c) => c.includes('poolCookieTen_abcdef12345')), false, 'Pool cookies must never supersede explicit options.cookie');
    });
  });

  it('2. P1 #2: 1-kw / 4-shard multi_dimensional run executes Stage-0 pivots with 0 InterestResource, defers keyword completion on partial_timeout, resumes via work_items_resumed & finalizes on clean 4/4', async () => {
    const nowMs = Date.parse('2026-12-20T18:00:00Z');
    const futureIso = new Date(nowMs + 30 * 86_400_000).toISOString();
    const workItems = new Map();
    let runRow = {
      id: 701, workspace_id: 1, folder_id: 12, cluster_id: null, run_type: 'discovery', status: 'running',
      cancel_requested_at: null, shards_total: 4, shards_completed: 0, shards_failed: 0,
      selected_keywords: ['fall nail ideas'], seed_queries: ['fall nail ideas'],
      surfaces_used: [],
      config_snapshot: { shard_plan: { strategy: 'multi_dimensional', effective_shards: 4 } },
      telemetry: { resume_attempt: 0, shards: {} }
    };
    const cadenceUpdated = [];

    const mdSql = createMockSql((q, vals) => {
      if (/FROM workspace_settings/i.test(q)) {
        return [{
          workspace_id: 1, guest_only_discovery: true, auth_max_concurrent_shards_per_cookie: 4,
          execution_mode: 'fleet', min_repin_count: 100, min_save_count: 0, max_pin_age_days: 30,
          extraction_targets: { search: { enabled: true, target_pins: 25 }, idea_page: { enabled: true, target_pins: 50 }, boards: { enabled: true, max_boards_per_keyword: 2, target_pins_per_board: 25 }, home_feed: { enabled: false } },
          pin_graph_rules: {}
        }];
      }
      if (/FROM workspace_cookie_pool/i.test(q)) return [];
      if (/FROM keyword_folders/i.test(q)) return [{ id: 12, workspace_id: 1, name: 'Nails', newborn_crawl_enabled: true, metadata: {} }];
      if (/FROM pinterest_interest_taxonomy/i.test(q)) {
        return [{
          slug: 'fall-nail-ideas', mapped: true, interest_id: '9123456', name: 'Fall Nail Ideas', url_name: 'fall-nail-ideas',
          search_volume: 45000, expires_at: futureIso, related_interests: [],
          ideas_pivots: [
            { label: 'short fall nails', full_name: 'short fall nails', url: '/ideas/short-fall-nails/9123457/', id: '9123457' },
            { label: 'autumn almond nails', full_name: 'autumn almond nails', url: '/ideas/autumn-almond-nails/9123458/', id: '9123458' }
          ]
        }];
      }
      if (/INSERT INTO newborn_run_work_items/i.test(q)) {
        const rows = vals.map(unwrapJson).find(Array.isArray) || [];
        const inserted = [];
        for (const r of rows) {
          const k = `${r.item_kind}:${r.item_key}`;
          if (!workItems.has(k)) {
            workItems.set(k, { item_kind: r.item_kind, item_key: r.item_key, shard_index: Number(r.shard_index || 0), status: 'pending', payload: r.payload || {} });
            inserted.push({ item_kind: r.item_kind, item_key: r.item_key, shard_index: Number(r.shard_index || 0) });
          }
        }
        return inserted;
      }
      if (/FROM newborn_run_work_items/i.test(q) && /total_work_items/i.test(q)) {
        const all = Array.from(workItems.values()).filter((x) => x.item_kind === 'keyword' || x.item_kind === 'pivot');
        return [{
          total_work_items: all.length,
          pending_work_items: all.filter((x) => x.status === 'pending').length,
          completed_work_items: all.filter((x) => x.status === 'completed').length,
          completed_keywords_count: all.filter((x) => x.item_kind === 'keyword' && x.status === 'completed').length,
          pending_keywords_count: all.filter((x) => x.item_kind === 'keyword' && x.status === 'pending').length,
          completed_pivots_count: all.filter((x) => x.item_kind === 'pivot' && x.status === 'completed').length,
          pending_pivots_count: all.filter((x) => x.item_kind === 'pivot' && x.status === 'pending').length,
          completed_keywords: all.filter((x) => x.item_kind === 'keyword' && x.status === 'completed').map((x) => x.item_key)
        }];
      }
      if (/FROM newborn_run_work_items/i.test(q) && /shard_index =/i.test(q)) {
        const sIdx = Number(vals[2]);
        return Array.from(workItems.values()).filter((x) => x.shard_index === sIdx && x.status === 'pending');
      }
      if (/FROM newborn_run_work_items/i.test(q) && /status = 'pending'/i.test(q)) {
        return Array.from(workItems.values()).filter((x) => (x.item_kind === 'keyword' || x.item_kind === 'pivot') && x.status === 'pending');
      }
      if (/UPDATE newborn_run_work_items nrwi[\s\S]*SET shard_index/i.test(q)) {
        const rows = vals.map(unwrapJson).find(Array.isArray) || [];
        for (const r of rows) { const it = workItems.get(`${r.item_kind}:${r.item_key}`); if (it) it.shard_index = Number(r.shard_index); }
        return rows;
      }
      if (/UPDATE newborn_run_work_items nrwi[\s\S]*SET status =/i.test(q)) {
        const rows = vals.map(unwrapJson).find(Array.isArray) || [];
        const updated = [];
        for (const r of rows) {
          const it = workItems.get(`${r.item_kind}:${r.item_key}`);
          if (it && it.status === 'pending') { it.status = String(vals[1] || 'completed'); updated.push(r); }
        }
        return updated;
      }
      if (/FROM newborn_runs/i.test(q) && /WHERE id =/i.test(q)) return [{ ...runRow }];
      if (/UPDATE newborn_runs/i.test(q) && /config_snapshot =/i.test(q)) {
        const snap = vals.map(unwrapJson).find((x) => x && typeof x === 'object' && x.shard_plan);
        if (snap) runRow = { ...runRow, config_snapshot: snap };
        return [{ id: runRow.id }];
      }
      if (/FROM newborn_run_candidates/i.test(q) && /verified_winners/i.test(q)) {
        return [{ verified_winners: 1, golden_pins_count: 0, db_net_new_pins: 1 }];
      }
      if (/FROM keyword_folder_items kfi/i.test(q) && /newborn_empty_cycles/i.test(q)) {
        const kws = vals.find(Array.isArray) || [];
        return kws.map((kw, i) => ({ id: i + 1, folder_id: 12, keyword_id: 200 + i, keyword: kw, newborn_empty_cycles: 0, newborn_cadence_days: 10, newborn_crawl_enabled: true }));
      }
      if (/UPDATE keyword_folder_items kfi/i.test(q)) {
        cadenceUpdated.push(...(vals.map(unwrapJson).find(Array.isArray) || []));
        return [];
      }
      return [];
    });

    // Stage-0 plan for 1 kw / 4 shards -> multi_dimensional with 2 pivots on S1 (ideas_feeds)
    const stage0 = await planAndPersistStage0WorkItems(mdSql, {
      runId: 701, workspaceId: 1, keywords: ['fall nail ideas'], requestedShards: 4, maxShards: 4,
      workspaceSettings: { guest_only_discovery: true, extraction_targets: { search: { enabled: true, target_pins: 25 }, idea_page: { enabled: true, target_pins: 50 }, boards: { enabled: true, max_boards_per_keyword: 2 }, home_feed: { enabled: false } } }
    });
    assert.deepEqual([stage0.strategy, stage0.effectiveShards, stage0.pivotsCount], ['multi_dimensional', 4, 2]);

    // S1 (ideas_feeds, pin_serp_capsules.enabled=false) executes both Stage-0 pivots with 0 InterestResource calls & leaves keyword pending
    const s1InterestUrls = [];
    const s1SearchQueries = [];
    const makeFetch = (interestSink, querySink) => async (url) => {
      const u = String(url);
      if (u.includes('InterestResource')) { interestSink.push(u); return okJson({ resource_response: { data: {} } }); }
      if (u.includes('BaseSearchResource/get')) {
        const opts = JSON.parse(new URL(u).searchParams.get('data') || '{}')?.options || {};
        querySink.push({ query: opts.query, rs: opts.rs });
        return okJson({ resource_response: { data: { results: [] }, bookmark: '-end-' } });
      }
      return okJson({ resource_response: { data: [], bookmark: '-end-' } });
    };

    await runNewbornFleetWorker({
      sql: mdSql, parsedArgs: { mode: 'db_run', runId: 701, workerIndex: 1, workerTotal: 4 },
      routerOptions: { fetchImpl: makeFetch(s1InterestUrls, s1SearchQueries) }, nowMs
    });
    assert.equal(s1InterestUrls.length, 0, 'S1 multi_dimensional ideas shard must fire 0 redundant InterestResource calls');
    assert.deepEqual(s1SearchQueries.map((x) => x.query).sort(), ['autumn almond nails', 'short fall nails']);
    assert.equal(workItems.get('pivot:short fall nails').status, 'completed');
    assert.equal(workItems.get('pivot:autumn almond nails').status, 'completed');
    assert.equal(workItems.get('keyword:fall nail ideas').status, 'pending', 'S1 must NOT prematurely complete shared keyword');

    // S0 (search) completes cleanly while keyword remains pending (deferKeywordCompletion=true)
    await runNewbornFleetWorker({
      sql: mdSql, parsedArgs: { mode: 'db_run', runId: 701, workerIndex: 0, workerTotal: 4 },
      routerOptions: { fetchImpl: makeFetch([], []) }, nowMs
    });
    assert.equal(workItems.get('keyword:fall nail ideas').status, 'pending', 'S0 must NOT prematurely complete shared keyword before S2/S3');

    // S3 partial_timeout -> Stage-2 commits 'partial', 0 cadence writes, and triggers Server-PAT Auto-Resume
    runRow = {
      ...runRow,
      shards_completed: 4,
      telemetry: {
        resume_attempt: 0,
        shards: {
          '0': { status: 'completed', scrolled_pins: 10 },
          '1': { status: 'completed', scrolled_pins: 10 },
          '2': { status: 'completed', scrolled_pins: 5 },
          '3': { status: 'partial_timeout', stop_reason: 'worker_wall_clock_budget', scrolled_pins: 0 }
        }
      }
    };
    const resumeCalls = [];
    const partCons = await consolidateNewbornDbRun(mdSql, {
      runId: 701, requestedWid: 1, nowMs,
      env: { APP_PUBLIC_URL: 'https://pae.example.com', API_SECRET_KEY: TEST_API_KEY },
      fetchImpl: async (u) => { resumeCalls.push(String(u)); return okJson({ success: true }, 202); }
    });
    assert.deepEqual([partCons.consolidatedRun.status, cadenceUpdated.length, resumeCalls.length], ['partial', 0, 1]);

    // Resume path: add already-completed keyword, dispatch updates strategy -> 'work_items_resumed', worker runs ONLY pending keyword
    workItems.set('keyword:already done kw', { item_kind: 'keyword', item_key: 'already done kw', shard_index: 0, status: 'completed', payload: {} });
    runRow = { ...runRow, status: 'queued', selected_keywords: ['already done kw', 'fall nail ideas'], seed_queries: ['already done kw', 'fall nail ideas'], telemetry: { resume_attempt: 1, shards: {} } };
    const resumedDispatch = await runNewbornFleetDispatch({ sql: mdSql, parsedArgs: { targetMode: 'db_run', runId: 701, workspaceId: 1 }, env: {}, nowMs });
    assert.equal(resumedDispatch.taskCount, 1);
    assert.equal(runRow.config_snapshot?.shard_plan?.strategy, 'work_items_resumed');

    const resInterest = [];
    const resQueries = [];
    await runNewbornFleetWorker({
      sql: mdSql, parsedArgs: { mode: 'db_run', runId: 701, workerIndex: 0, workerTotal: 1 },
      routerOptions: { fetchImpl: makeFetch(resInterest, resQueries) }, nowMs
    });
    assert.equal(resInterest.length, 0);
    assert.ok(resQueries.every((x) => x.query !== 'already done kw'), 'Resumed worker must skip already-completed keywords');
    assert.equal(workItems.get('keyword:fall nail ideas').status, 'completed');

    // Clean 4/4 multi_dimensional run finalizes deferred keyword and advances cadence
    workItems.delete('keyword:already done kw');
    workItems.get('keyword:fall nail ideas').status = 'pending';
    runRow = {
      ...runRow, status: 'running', shards_total: 4, shards_completed: 4, shards_failed: 0,
      selected_keywords: ['fall nail ideas'], seed_queries: ['fall nail ideas'],
      config_snapshot: { shard_plan: { strategy: 'multi_dimensional', effective_shards: 4 } },
      telemetry: { resume_attempt: 0, shards: { '0': { status: 'completed' }, '1': { status: 'completed' }, '2': { status: 'completed' }, '3': { status: 'completed' } } }
    };
    const cleanCons = await consolidateNewbornDbRun(mdSql, { runId: 701, requestedWid: 1, nowMs, env: {} });
    assert.deepEqual([cleanCons.consolidatedRun.status, workItems.get('keyword:fall nail ideas').status, cadenceUpdated.length], ['completed', 'completed', 1]);
  });

  it('3. P1 #3 + P2: test_all surfaces decrypt-failed rows & Settings UI emits error toast; single-cookie expired probe preserves valid sibling health', async () => {
    const encBad = encryptSecret('_pinterest_sess=wrongKeySecret_12345; _auth=1', { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: WRONG_KEY_HEX } });
    const encGood = encryptSecret('_pinterest_sess=goodSiblingSecret_67890; _auth=1', { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
    const encExp = encryptSecret('_pinterest_sess=expiredSibling_11223344; _auth=1', { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });

    // 3a. test_all: true on decrypt-failed cookie
    const badPool = [{ id: 1, workspace_id: 1, label: 'Corrupt', cookie_enc: encBad, is_enabled: true, cookie_health: 'valid', cookie_checked_at: null, cookie_last_error: null, auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0 }];
    const persistedHealths = [];
    const badSql = createMockSql((q, vals) => {
      if (/FROM workspaces\b/i.test(q)) return [{ id: 1, name: 'WS1', is_default: true }];
      if (/FROM workspace_settings\b/i.test(q)) return [{ workspace_id: 1, guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: 4 }];
      if (/UPDATE workspace_cookie_pool/i.test(q)) {
        badPool[0].cookie_health = String(vals[0]);
        badPool[0].cookie_last_error = String(vals[1] || '');
        persistedHealths.push(badPool[0].cookie_health);
        return [{ ...badPool[0] }];
      }
      if (/FROM workspace_cookie_pool/i.test(q)) return badPool.map((r) => ({ ...r }));
      return [];
    });

    const badApp = makeTestApp({ sql: badSql, env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
    let testAllPayload;
    try {
      const res = await badApp.inject({ method: 'POST', url: '/api/workspaces/cookies/test', headers: AUTH(1), payload: { test_all: true } });
      assert.equal(res.statusCode, 200, res.body);
      testAllPayload = res.json();
      assert.deepEqual(
        [testAllPayload.misconfigured, testAllPayload.has_cookie, testAllPayload.cookie_health, testAllPayload.is_valid, persistedHealths],
        [true, false, 'decrypt_failed', false, ['decrypt_failed']]
      );
      assert.deepEqual([testAllPayload.results.length, testAllPayload.results[0].cookie_health], [1, 'decrypt_failed']);
    } finally {
      await badApp.close();
    }

    // Settings UI testZoneACookie() must emit 'error' toast (never green 'success')
    const toasts = [];
    const setRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('settings').code,
      factoryExpr: 'window.settingsApp()',
      pathname: '/settings',
      fetchImpl: async (url) => (String(url).includes('/api/workspaces/cookies/test') ? okJson(testAllPayload) : okJson({ success: true, cookies: [], pool_size: 1, healthy_count: 0, expired_count: 1 }))
    });
    setRig.appInstance.notify = (msg, kind) => toasts.push({ msg, kind });
    await setRig.appInstance.testZoneACookie();
    assert.equal(toasts[0]?.kind, 'error', 'Decrypt-failed test_all response must show error toast (never success)');

    // 3b. P2: Single-cookie probe of expired cookie #2 alongside healthy sibling #1 preserves aggregate valid health
    const sibPool = [
      { id: 1, workspace_id: 1, label: 'Healthy #1', cookie_enc: encGood, is_enabled: true, cookie_health: 'valid', cookie_checked_at: '2026-12-20T00:00:00Z', cookie_last_error: null, auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0 },
      { id: 2, workspace_id: 1, label: 'Expired #2', cookie_enc: encExp, is_enabled: true, cookie_health: 'untested', cookie_checked_at: null, cookie_last_error: null, auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0 }
    ];
    const sibSql = createMockSql((q, vals) => {
      if (/FROM workspaces\b/i.test(q)) return [{ id: 1, name: 'WS1', is_default: true }];
      if (/FROM workspace_settings\b/i.test(q)) return [{ workspace_id: 1, guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: 4 }];
      if (/UPDATE workspace_cookie_pool/i.test(q)) {
        const target = sibPool.find((r) => r.id === Number(vals[2]));
        if (target) { target.cookie_health = String(vals[0]); target.cookie_last_error = vals[1]; target.cookie_checked_at = '2026-12-20T01:00:00Z'; }
        return target ? [{ ...target }] : [];
      }
      if (/FROM workspace_cookie_pool/i.test(q)) {
        if (/WHERE id =/i.test(q)) return sibPool.filter((r) => r.id === Number(vals[0])).map((r) => ({ ...r }));
        return sibPool.map((r) => ({ ...r }));
      }
      return [];
    });
    const sibApp = makeTestApp({
      sql: sibSql,
      env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX, PINTEREST_COOKIE_PROBE_FN: async () => ({ valid: false, inconclusive: false, status: 401, error: 'HTTP_401' }) }
    });
    try {
      const rSib = await sibApp.inject({ method: 'POST', url: '/api/workspaces/cookies/2/test', headers: AUTH(1), payload: { execution_mode: 'direct' } });
      assert.equal(rSib.statusCode, 200, rSib.body);
      const b = rSib.json();
      assert.deepEqual(
        [b.is_valid, b.cookie.id, b.cookie.cookie_health, b.cookie_health, b.has_cookie, b.preview, b.healthy_count, b.expired_count],
        [false, 2, 'expired', 'valid', true, '[CONFIGURED]', 1, 1]
      );
    } finally {
      await sibApp.close();
    }
  });

  it('4. P1 #4: PG fatal 42703 inside cookie write routes rethrows HTTP 500 (never swallowed as 400)', async () => {
    const fatalSql = createMockSql((q) => {
      if (/FROM workspaces\b/i.test(q)) return [{ id: 1, name: 'WS1', is_default: true }];
      if (/workspace_cookie_pool/i.test(q)) throw Object.assign(new Error('column "bad_col" does not exist'), { code: '42703' });
      return [];
    });
    const app = makeTestApp({ sql: fatalSql, env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
    try {
      for (const [method, url, payload] of [
        ['POST', '/api/workspaces/cookies', { cookie: '_pinterest_sess=validPayload_123456; _auth=1', label: 'A' }],
        ['PATCH', '/api/workspaces/cookies/1', { label: 'Renamed' }],
        ['DELETE', '/api/workspaces/cookies', undefined]
      ]) {
        const res = await app.inject({ method, url, headers: AUTH(1), ...(payload !== undefined ? { payload } : {}) });
        assert.equal(res.statusCode, 500, `${method} ${url} must rethrow PG 42703 as HTTP 500 (got ${res.statusCode})`);
      }
    } finally {
      await app.close();
    }
  });

  it('5. P2 SQL: listNewbornKeywordClusters wraps pagination in WITH paged AS before LEFT JOIN LATERAL & linkKeywordExpansionsOnIntakeTx uses FOR UPDATE OF ke', async () => {
    const clSql = createMockSql(() => []);
    await listNewbornKeywordClusters(clSql, { workspaceId: 1, limit: 15 });
    const clText = clSql.calls[0]?.sql || '';
    const idxPaged = clText.search(/WITH paged AS\s*\([\s\S]*ORDER BY nkc\.updated_at DESC, nkc\.id DESC[\s\S]*LIMIT/i);
    const idxLateral = clText.search(/FROM paged p[\s\S]*LEFT JOIN LATERAL/i);
    assert.ok(idxPaged >= 0 && idxLateral > idxPaged, 'WITH paged AS (... LIMIT ...) must strictly precede FROM paged p LEFT JOIN LATERAL');
    assert.match(clText, /ORDER BY p\.updated_at DESC, p\.id DESC;\s*$/i);

    const expSql = createMockSql(() => []);
    await linkKeywordExpansionsOnIntakeTx(expSql, { workspaceId: 1, folderId: 10, clusterId: 5, registeredKeywords: [{ id: 1, keyword: 'oak lamp' }] });
    assert.match(expSql.calls[0]?.sql || '', /ORDER BY ke\.id ASC\s+FOR UPDATE OF ke/i, 'linkKeywordExpansionsOnIntakeTx must lock strictly FOR UPDATE OF ke');
  });
});
