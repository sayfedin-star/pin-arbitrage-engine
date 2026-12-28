/**
 * tests/142-batch3-overnight-turbo-and-fleet-caps.test.mjs
 *
 * Batch 3 Fleet & Overnight Turbo Behavioral Regression Locks (<= 490 NL, LF-only, 0 node:fs, 0 public IPv4):
 *  1. Lock #4: `applyCookieAwareShardCap` on Daily Pulse `phase1a-serp` & Related Pins `plan-crawl`,
 *     plus `createShardCookiePoolSession` shard-rotation & 401 failover in `cluster-intel-crawl.mjs`.
 *  2. Lock #5A: `overnight-orchestrator.yml` static hygiene locks (live + negative synthetic bypass rejections)
 *     and 2-regime `fleet-lane-budget.mjs`.
 *  3. Lock #5B: Creator Sync Phase 2 overnight same-UTC-day skip (`TRIGGER_SOURCE=overnight`).
 *  4. Lock #5C: Newborn partial/failed chain-advance + `08:00 UTC` Morning Cutoff + `POST /api/overnight/tail-drain/start`.
 *  5. Lock #5D: Standalone `maintenance-retention.mjs` (120s budget, 33 hot tables, `total_deleted` vs `total_nullified`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { encryptSecret, buildWorkspaceCookieAad } from '../src/lib/secret-crypto.mjs';
import { DEFAULT_OVERNIGHT_TAIL_CUTOFF_UTC, evaluateOvernightTailCutoff } from '../src/modules/workspaces/context.mjs';
import { applyCookieAwareShardCap } from '../src/modules/workspaces/cookie-pool.mjs';
import { runOvernightTailDrain } from '../src/routes/overnight-routes.mjs';
import { resolveFleetLaneBudget } from '../src/lib/fleet-lane-budget.mjs';
import { runKeywordFleetDispatch } from '../scripts/lib/keyword-fleet-dispatch.mjs';
import { resolvePhase1ACookieAwareCap } from '../scripts/lib/keyword-fleet-dispatch-folder-queries.mjs';
import { runClusterIntelligenceMain } from '../scripts/lib/cluster-intel-runner.mjs';
import { crawlSeed } from '../scripts/lib/cluster-intel-crawl.mjs';
import { consolidateNewbornDbRun } from '../scripts/lib/newborn-fleet-consolidate-helpers.mjs';
import {
  resolveCreatorForceRefresh,
  buildCreatorPhase2FreshnessClause,
  isWithinCreatorPidgetsDedupWindow
} from '../scripts/lib/creator-velocity-velocity.mjs';
import {
  DEFAULT_MAINTENANCE_BUDGET_MS,
  HOT_ANALYZE_TABLES,
  parseMaintenanceRetentionArgs,
  runMaintenanceRetention
} from '../scripts/maintenance-retention.mjs';
import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import {
  TEST_API_KEY,
  TEST_ENCRYPTION_KEY_HEX,
  TEST_SHIELD_PIN,
  createMockSql,
  loadWorkflowText,
  loginTestSession,
  withMockedGlobalFetch,
  withTempSyntheticRepo,
  okJson
} from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';
import { _resetLoginRateLimiterForTest } from '../src/http/client-ip.mjs';

const AUTH_HDR = (wid = 1) => ({
  'x-api-key': TEST_API_KEY,
  'x-workspace-id': String(wid),
  'content-type': 'application/json'
});

describe('142.1 [Lock #4] Cookie-Aware Shard Cap on Daily Pulse & Related Pins + Pool Failover in cluster-intel-crawl', () => {
  it('caps Daily Pulse phase1a-serp and Related Pins plan-crawl to K*M while keeping Zone-B Phase 1B/plan-enrich at 20/20', async () => {
    const kwRows500 = Array.from({ length: 500 }, (_, i) => ({
      id: i + 1, keyword: `boho decor ${i + 1}`, target_pin_count: 25, effective_serp_top_n: 25
    }));
    const makePulseSql = ({ healthyCookies, maxPerCookie, guestOnly = false }) => createMockSql((q) => {
      if (/FROM\s+workspace_settings/i.test(q)) {
        return [{ workspace_id: 1, default_serp_top_n: 25, guest_only_discovery: guestOnly, auth_max_concurrent_shards_per_cookie: maxPerCookie }];
      }
      if (/FROM\s+workspace_cookie_pool/i.test(q)) {
        return Array.from({ length: healthyCookies }, (_, i) => ({
          id: i + 1, workspace_id: 1, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null
        }));
      }
      if (/FROM\s+(tracked|workspace)_keywords/i.test(q)) return kwRows500;
      if (/COUNT/i.test(q)) return [{ remaining: 55000, total: 55000, cnt: 55000 }];
      return [];
    });

    const envPulse = { TARGET_KEYWORD: 'all', WORKSPACE_ID: '1', TRIGGER_SOURCE: 'overnight', DYNAMIC_SHARD_SIZING: 'true' };
    // Overnight Daily Pulse: K=2, M=4 -> Phase 1A capped to 8, Zone-B Phase 1B stays full 20
    const resCapped = await runKeywordFleetDispatch({ sql: makePulseSql({ healthyCookies: 2, maxPerCookie: 4, guestOnly: false }), env: envPulse });
    assert.deepEqual([resCapped.phase1aMatrixTasks.length, resCapped.matrixTasks.length], [8, 20]);

    // Daily Pulse SERP honors Pure Guest (guest_only_discovery -> uncapped 20) & K=0 -> 20, while legacy M=0 normalizes to Auto Adaptive (K=1 @2.0 RPS -> 2)
    const resDiscGuest = await runKeywordFleetDispatch({ sql: makePulseSql({ healthyCookies: 1, maxPerCookie: 2, guestOnly: true }), env: envPulse });
    const resZeroK = await runKeywordFleetDispatch({ sql: makePulseSql({ healthyCookies: 0, maxPerCookie: 4, guestOnly: false }), env: envPulse });
    const resLegacyZeroM = await runKeywordFleetDispatch({ sql: makePulseSql({ healthyCookies: 1, maxPerCookie: 0, guestOnly: false }), env: envPulse });
    assert.deepEqual([resDiscGuest.phase1aMatrixTasks.length, resZeroK.phase1aMatrixTasks.length, resLegacyZeroM.phase1aMatrixTasks.length], [20, 20, 2]);
    assert.deepEqual([
      applyCookieAwareShardCap({ plannedShards: 20, healthyPoolCount: 1, authMaxConcurrentShardsPerCookie: 2, guestOnly: true }),
      applyCookieAwareShardCap({ plannedShards: 20, healthyPoolCount: 1, authMaxConcurrentShardsPerCookie: 0 }),
      applyCookieAwareShardCap({ plannedShards: 20, healthyPoolCount: 1, authMaxConcurrentShardsPerCookie: 20 }),
      applyCookieAwareShardCap({ plannedShards: 20, healthyPoolCount: 1, authMaxConcurrentShardsPerCookie: 6 })
    ], [20, 2, 20, 6]);

    // Related Pins plan-crawl (Zone-A capped by K*M) vs plan-enrich (Zone-B uncapped 20/20)
    const envKeys = ['WORKSPACE_ID', 'FOLDER_ID', 'TARGET_PIN_ID', 'GITHUB_OUTPUT', 'TRIGGER_SOURCE'];
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    const savedArgv = process.argv.slice();
    try {
      process.argv = ['node', 'cluster-intelligence.mjs'];
      const runClusterPlan = async (jobMode, { healthyCookies, maxPerCookie }) => {
        Object.assign(process.env, {
          WORKSPACE_ID: '1',
          FOLDER_ID: '',
          GITHUB_OUTPUT: '',
          TRIGGER_SOURCE: 'overnight_tail',
          TARGET_PIN_ID: Array.from({ length: 25 }, (_, i) => String(100000000000 + i)).join(',')
        });
        const mockSql = createMockSql((q) => {
          if (/FROM\s+workspace_settings/i.test(q)) return [{ workspace_id: 1, guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: maxPerCookie }];
          if (/FROM\s+workspace_cookie_pool/i.test(q)) {
            return Array.from({ length: healthyCookies }, (_, i) => ({ id: i + 1, workspace_id: 1, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null }));
          }
          if (/COUNT\(DISTINCT\s+cgn\.candidate_pin_id\)/i.test(q)) return [{ cnt: 12000 }];
          return [];
        });
        return runClusterIntelligenceMain({
          getSql: () => mockSql, sql: mockSql, noRetrySql: mockSql, sqlWithRetry: (fn) => fn(),
          enrichCandidatesWithPinMetrics: async () => ({ enrichedRows: [] }),
          buildTargetPinSeeds: (ids) => ids.map((pin_id) => ({ pin_id, workspace_id: 1 })),
          jobMode
        });
      };
      const crawlCapped = await runClusterPlan('plan-crawl', { healthyCookies: 2, maxPerCookie: 3 });
      const crawlZeroK = await runClusterPlan('plan-crawl', { healthyCookies: 0, maxPerCookie: 3 });
      const enrichFull = await runClusterPlan('plan-enrich', { healthyCookies: 2, maxPerCookie: 3 });
      assert.deepEqual([crawlCapped.shardCount, crawlZeroK.shardCount, enrichFull.enrichShardCount], [6, 20, 20]);
    } finally {
      process.argv = savedArgv;
      for (const k of envKeys) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
    }
    assert.equal(applyCookieAwareShardCap({ plannedShards: 20, healthyPoolCount: 3, authMaxConcurrentShardsPerCookie: 4 }), 12);

    // Multi-workspace all-workspaces Phase 1A cap SQL must exclude cooldown-active cookies
    const multiWsSql = createMockSql((q) => {
      if (/workspace_cookie_pool wcp/i.test(q)) {
        return [
          { workspace_id: 1, healthy_count: 2, auth_max_concurrent_shards_per_cookie: 4 },
          { workspace_id: 2, healthy_count: 1, auth_max_concurrent_shards_per_cookie: 3 }
        ];
      }
      return [];
    });
    const multiCap = await resolvePhase1ACookieAwareCap(multiWsSql, { plannedShards: 20, workspaceId: null, serpKeywordIds: [11, 22] });
    assert.equal(multiCap, 11, 'Multi-workspace cap must sum per-WS caps: min(20, 2*4 + 1*3) = 11');
    assert.match(multiWsSql.calls[0]?.sql || '', /auth_cooldown_until\s+IS\s+NULL\s+OR\s+wcp\.auth_cooldown_until\s*<=\s*NOW\(\)/i);
  });

  it('uses createShardCookiePoolSession in cluster-intel-crawl.mjs for shard rotation and 401 failover to healthy sibling', async () => {
    const rawC1 = '_pinterest_sess=clusterPoolCookieOne_111111; _auth=1';
    const rawC2 = '_pinterest_sess=clusterPoolCookieTwo_222222; _auth=1';
    const env = { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX };
    const enc1 = encryptSecret(rawC1, { aad: buildWorkspaceCookieAad(2), env });
    const enc2 = encryptSecret(rawC2, { aad: buildWorkspaceCookieAad(2), env });

    const sql = createMockSql((q) => {
      if (/FROM\s+workspace_settings/i.test(q)) {
        return [{ workspace_id: 2, guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: 4, pin_graph_rules: { engine_mode: 'seo_pure', max_pages: 1 }, extraction_targets: {} }];
      }
      if (/FROM\s+workspace_cookie_pool/i.test(q)) {
        return [
          { id: 10, workspace_id: 2, label: 'Slot1', cookie_enc: enc1, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0 },
          { id: 20, workspace_id: 2, label: 'Slot2', cookie_enc: enc2, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0 }
        ];
      }
      return [];
    });

    const seenCookies = [];
    const fetchImpl = async (_url, init = {}) => {
      const ck = String(init?.headers?.Cookie || init?.headers?.cookie || '');
      seenCookies.push(ck);
      if (ck.includes('clusterPoolCookieOne_111111')) return new Response('Unauthorized', { status: 401 });
      return okJson({
        resource_response: {
          data: [{ id: '900000000123', type: 'pin', title: 'Recovered Sibling Pin', save_count: 150, images: { orig: { url: 'https://i.pinimg.com/originals/aa/bb/cc/aabbcc.jpg' }, '736x': { url: 'https://i.pinimg.com/736x/aa/bb/cc/aabbcc.jpg' } } }],
          bookmark: '-end-'
        }
      });
    };

    const res = await crawlSeed(
      sql,
      { pin_id: '800000000999', workspace_id: 2, label: 'Failover Seed', max_pages: 1 },
      { sqlWithRetry: (fn) => fn(), noRetrySql: sql, shardIndex: 0, fetchImpl, skipDelay: true, skipEnrich: true, env }
    );
    assert.ok(seenCookies.some((c) => c.includes('clusterPoolCookieOne_111111')), 'Shard 0 must attempt Slot1 first');
    assert.ok(seenCookies.some((c) => c.includes('clusterPoolCookieTwo_222222')), '401 on Slot1 must fail over to healthy sibling Slot2');
    assert.ok(res.totalCandidates >= 1, 'Recovered sibling Slot2 must harvest candidates');

    // Shard 1 rotates to Slot2 first (zero 401 wasted on Slot1)
    const shard1Cookies = [];
    await crawlSeed(
      sql,
      { pin_id: '800000000999', workspace_id: 2, label: 'Rotated Seed', max_pages: 1 },
      {
        sqlWithRetry: (fn) => fn(), noRetrySql: sql, shardIndex: 1, skipDelay: true, skipEnrich: true, env,
        fetchImpl: async (_u, init = {}) => {
          shard1Cookies.push(String(init?.headers?.Cookie || init?.headers?.cookie || ''));
          return okJson({ resource_response: { data: [], bookmark: '-end-' } });
        }
      }
    );
    assert.ok(shard1Cookies[0]?.includes('clusterPoolCookieTwo_222222'), 'Shard 1 must rotate to Slot2 first');
  });
});

describe('142.2 [Lock #5A] overnight-orchestrator.yml Static Hygiene Locks & 2-Regime Fleet Lane Budget', () => {
  it('passes real repo 9-workflow hygiene, rejects overnight anti-patterns synthetically, and locks 2-regime lane budget', async () => {
    const live = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.equal(live.ok, true, `Live workflow hygiene failed: ${live.errors.join(' | ')}`);
    assert.deepEqual([live.workflowCount, live.dbJobCount, live.setupActionCount], [9, 25, 25]);

    const realOv = await loadWorkflowText('overnight-orchestrator.yml');
    assert.match(realOv, /cron:\s*['"]17 3 \* \* \*['"]/);
    assert.match(realOv, /group:\s*['"]?overnight-turbo-train['"]?/);
    assert.equal(/secrets:\s*inherit/i.test(realOv), false);
    assert.match(await loadWorkflowText('related-pins-crawler.yml'), /source=overnight_tail&trigger_source=overnight_tail/);

    // Negative synthetic checks against real workflow files via withTempSyntheticRepo (0 node:fs)
    const wfNames = [
      'ci.yml', 'overnight-orchestrator.yml', 'keyword-intelligence-velocity.yml', 'crawler-pipeline.yml',
      'taxonomy-harvester.yml', 'creator-profile-metrics.yml', 'domain-intelligence.yml',
      'newborn-hunter.yml', 'related-pins-crawler.yml'
    ];
    const baseWf = Object.fromEntries(await Promise.all(wfNames.map(async (n) => [`.github/workflows/${n}`, await loadWorkflowText(n)])));
    const baseActions = {
      '.github/actions/setup-db-bridge/action.yml': "runs:\n  using: 'node24'\n  main: 'main.mjs'\n  post: 'post.mjs'\n  post-if: 'always()'\ninputs:\n  machine-id:\n    default: ''\n  db-hostname:\n    default: ''\n  shard-index:\n    default: ''\n",
      '.github/actions/setup-db-bridge/main.mjs': 'export {};\n',
      '.github/actions/setup-db-bridge/post.mjs': 'export {};\n',
      '.github/actions/setup-pae-node/action.yml': "runs:\n  using: 'composite'\n  steps:\n    - uses: actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444 # v5.0.0\n    - uses: actions/cache@caa296126883cff596d87d8935842f9db880ef25 # v5.1.0\n      with:\n        path: node_modules\n        key: ${{ hashFiles('package.json', 'package-lock.json', 'scripts/patch-postgres.mjs') }}\n    - run: npm ci --omit=dev\n",
      '.github/actions/notify-fanout/action.yml': "inputs:\n  app-public-url:\n    required: true\n  api-secret-key:\n    required: true\n  scopes:\n    required: true\nruns:\n  using: 'node24'\n  main: 'main.mjs'\n",
      '.github/actions/notify-fanout/main.mjs': 'export {};\n'
    };
    const baseRepo = { ...baseWf, ...baseActions };

    await withTempSyntheticRepo('pae-142-ok-', baseRepo, async (rootDir) => {
      const baseRes = verifyWorkflowVaultAndDualModeHygiene(rootDir);
      assert.equal(baseRes.ok, true, `Baseline synthetic repo failed: ${baseRes.errors.join(' | ')}`);
    });

    const mutations = [
      ['secrets: inherit', '.github/workflows/overnight-orchestrator.yml', realOv.replace(/secrets:\n\s+DATABASE_URL:/, 'secrets: inherit\n    #'), /secrets: inherit/i],
      ['dynamic concurrency', '.github/workflows/overnight-orchestrator.yml', realOv.replace('overnight-turbo-train', '${{ github.workflow }}'), /static slug|overnight-turbo-train/i],
      ['worker cron', '.github/workflows/crawler-pipeline.yml', baseWf['.github/workflows/crawler-pipeline.yml'].replace('on:\n', "on:\n  schedule:\n    - cron: '0 4 * * *'\n"), /0 schedule triggers/i],
      ['missing always()', '.github/workflows/overnight-orchestrator.yml', realOv.replace(/always\(\)\s*&&\s*!cancelled\(\)/, 'success()'), /always\(\) && !cancelled\(\)/i],
      ['wrong maintenance PG_POOL_MAX', '.github/workflows/overnight-orchestrator.yml', realOv.replace("PG_POOL_MAX: '4'", "PG_POOL_MAX: '2'"), /PG_POOL_MAX.*4/i],
      ['cookie secret leak on creator-sync', '.github/workflows/overnight-orchestrator.yml', realOv.replace(/creator-sync:\n/, 'creator-sync:\n    # COOKIE_ENCRYPTION_KEY: ${{ secrets.COOKIE_ENCRYPTION_KEY }}\n'), /COOKIE_ENCRYPTION_KEY/i],
      ['dropped overnight_tail Chain-Drain propagation', '.github/workflows/related-pins-crawler.yml', baseWf['.github/workflows/related-pins-crawler.yml'].replace(/inputs\.trigger_source == 'overnight_tail'/g, "inputs.trigger_source == 'never'").replace(/trigger_source=overnight_tail/g, 'trigger_source=related_drain'), /Chain-Drain step must forward overnight_tail/i]
    ];
    for (const [label, targetRel, mutatedText, errPattern] of mutations) {
      await withTempSyntheticRepo('pae-142-mut-', { ...baseRepo, [targetRel]: mutatedText }, async (rootDir) => {
        assert.throws(
          () => verifyWorkflowVaultAndDualModeHygiene(rootDir),
          errPattern,
          `${label}: expected hygiene failure matching ${errPattern}`
        );
      });
    }

    // 2-regime fleet-lane-budget SSOT
    for (const trig of ['overnight', 'overnight_tail', 'cron', 'schedule', 'scheduled_rehunt', 'related_drain']) {
      assert.equal(resolveFleetLaneBudget({ workflow: 'daily_pulse', triggerSource: trig }).maxShards, 20, `${trig} must get 20 shards`);
    }
    assert.equal(resolveFleetLaneBudget({ workflow: 'daily_pulse', triggerSource: 'interactive', keywordCount: 50 }).maxShards, 12);
    assert.equal(resolveFleetLaneBudget({ workflow: 'newborn', triggerSource: 'manual', keywordCount: 250 }).maxShards, 16);
    assert.equal(resolveFleetLaneBudget({ workflow: 'taxonomy', triggerSource: 'fanout' }).maxShards, 6);
    assert.deepEqual([
      resolveFleetLaneBudget({ workflow: 'daily_pulse', triggerSource: 'overnight', zone: 'zone_a', healthyCookieCount: 1, maxShardsPerCookie: 0 }).maxShards,
      resolveFleetLaneBudget({ workflow: 'daily_pulse', triggerSource: 'overnight', zone: 'zone_a', healthyCookieCount: 1, maxShardsPerCookie: 7 }).maxShards,
      resolveFleetLaneBudget({ workflow: 'daily_pulse', triggerSource: 'overnight', zone: 'zone_a', healthyCookieCount: 1, maxShardsPerCookie: 6 }).maxShards,
      resolveFleetLaneBudget({ workflow: 'daily_pulse', triggerSource: 'overnight', zone: 'zone_a', healthyCookieCount: 0, maxShardsPerCookie: 4 }).maxShards,
      resolveFleetLaneBudget({ workflow: 'daily_pulse', triggerSource: 'overnight', zone: 'zone_a', healthyCookieCount: 1, maxShardsPerCookie: 2, guestOnly: true }).maxShards,
      resolveFleetLaneBudget({ workflow: 'daily_pulse', triggerSource: 'interactive', phase1bOnly: true }).maxShards
    ], [2, 7, 6, 20, 20, 20]);
  });
});

describe('142.3 [Lock #5B] Creator Daytime Interactive Freshness & Pidgets 10m Dedup (Overnight Shim Removed)', () => {
  it('enforces explicit FORCE_REFRESH flags, daytime 10m Pidgets dedup + 18h freshness SQL, and strict 10-minute dedup window', async () => {
    assert.equal(resolveCreatorForceRefresh({ env: { GITHUB_EVENT_NAME: 'workflow_dispatch', FORCE_REFRESH: 'false' } }), false);
    assert.equal(resolveCreatorForceRefresh({ env: { GITHUB_EVENT_NAME: 'workflow_dispatch', FORCE_REFRESH: 'true' } }), true);
    assert.equal(resolveCreatorForceRefresh({ env: { GITHUB_EVENT_NAME: 'workflow_dispatch', TRIGGER_SOURCE: 'manual' } }), true);

    const daySql = createMockSql(() => []);
    await daySql`SELECT 1 WHERE ${buildCreatorPhase2FreshnessClause(daySql, { forceRefresh: false })}`;
    const dayText = daySql.calls[0]?.sql || '';
    assert.match(dayText, /MAKE_INTERVAL\(hours =>/i);
    assert.match(dayText, /MAKE_INTERVAL\(mins =>/i);
    assert.equal(/hydration_attempted_utc/i.test(dayText), false, 'Overnight Phase-2 dedup shim must stay removed');

    const nowMs = Date.parse('2026-12-21T06:00:00.000Z');
    const fiveMinAgo = '2026-12-21T05:55:00.000Z';
    const threeHoursAgoSameDay = '2026-12-21T03:00:00.000Z';
    const priorUtcDay = '2026-12-20T23:55:00.000Z';
    assert.equal(isWithinCreatorPidgetsDedupWindow(fiveMinAgo, nowMs), true);
    assert.equal(isWithinCreatorPidgetsDedupWindow(threeHoursAgoSameDay, nowMs), false);
    assert.equal(isWithinCreatorPidgetsDedupWindow(priorUtcDay, nowMs), false);
  });
});

describe('142.4 [Lock #5C] Newborn Partial/Failed Chain-Advance, 08:00 UTC Morning Cutoff & /api/overnight/tail-drain/start', () => {
  it('enforces 08:00 UTC Morning Cutoff, machine-only auth, Newborn-first -> Related Pins handoff, and partial/failed chain-advance', async () => {
    assert.equal(DEFAULT_OVERNIGHT_TAIL_CUTOFF_UTC, '08:00');
    assert.equal(evaluateOvernightTailCutoff({ env: {}, nowMs: Date.parse('2026-12-21T07:59:00Z') }).past_cutoff, false);
    assert.equal(evaluateOvernightTailCutoff({ env: {}, nowMs: Date.parse('2026-12-21T08:00:00Z') }).past_cutoff, true);
    assert.equal(evaluateOvernightTailCutoff({ env: { OVERNIGHT_TAIL_CUTOFF_UTC: '06:30' }, nowMs: Date.parse('2026-12-21T06:29:00Z') }).past_cutoff, false);
    assert.equal(evaluateOvernightTailCutoff({ env: { OVERNIGHT_TAIL_CUTOFF_UTC: '06:30' }, nowMs: Date.parse('2026-12-21T06:30:00Z') }).past_cutoff, true);

    // 1. Cutoff reached at 08:05 UTC -> 0 dispatches & handoff_to_related_pins: false
    const emptySql = createMockSql(() => []);
    const cutRes = await runOvernightTailDrain(emptySql, {
      env: { GITHUB_PAT: 'pat_test', GITHUB_REPOSITORY: 'owner/repo' },
      nowMs: Date.parse('2026-12-21T08:05:00Z')
    });
    assert.deepEqual([cutRes.stage, cutRes.cutoff_reached, cutRes.handoff_to_related_pins, cutRes.newborn.dispatched_count, cutRes.related_pins.dispatched_count], ['cutoff_reached', true, false, 0, 0]);
    assert.equal(emptySql.calls.length, 0, 'Past Morning Cutoff must abort before touching DB');

    // 2. Before cutoff (03:30 UTC): Newborn due -> launches Newborn ONLY (defers Related Pins)
    const dispatches = [];
    const nbDueSql = createMockSql((q) => {
      if (/due_keywords[\s\S]*FROM keyword_folders kf/i.test(q)) {
        return [{ folder_id: 10, workspace_id: 1, folder_name: 'Due Camp', newborn_crawl_enabled: true, newborn_cadence_days: 10, ws_default_cadence_days: 10, metadata: {}, due_keywords: ['linen lamp'] }];
      }
      if (/FROM keyword_folders\b/i.test(q)) return [{ id: 10, workspace_id: 1, name: 'Due Camp', newborn_crawl_enabled: true, metadata: {} }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, guest_only_discovery: false, extraction_targets: {}, pin_graph_rules: {} }];
      if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 910, status: 'queued', shards_total: 7 }];
      return [];
    });
    await withMockedGlobalFetch(async (url, init) => {
      dispatches.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
      return new Response(null, { status: 204 });
    }, async () => {
      const nbFirst = await runOvernightTailDrain(nbDueSql, {
        env: { GITHUB_PAT: 'pat_test', GITHUB_REPOSITORY: 'owner/repo' },
        nowMs: Date.parse('2026-12-21T03:30:00Z')
      });
      assert.deepEqual([nbFirst.stage, nbFirst.handoff_to_related_pins, nbFirst.related_pins.deferred, nbFirst.newborn.dispatched_count], ['newborn_rehunt', false, true, 1]);
      assert.equal(dispatches.length, 1);
      assert.match(dispatches[0].url, /newborn-hunter\.yml\/dispatches$/);
      assert.equal(dispatches[0].body.inputs.trigger_source, 'overnight_tail');

      // 3. Before cutoff (03:30 UTC) with 0 due Newborn folders & 0 active Newborn runs -> hands off to Related Pins
      const handoffRes = await runOvernightTailDrain(emptySql, {
        env: { GITHUB_PAT: 'pat_test', GITHUB_REPOSITORY: 'owner/repo' },
        nowMs: Date.parse('2026-12-21T03:30:00Z')
      });
      assert.deepEqual([handoffRes.handoff_to_related_pins, handoffRes.cutoff_reached, handoffRes.stage], [true, false, 'idle']);

      // 3b. P1-2 Multi-WS collision guard & global handoff: WS1 empty, WS2 active Newborn -> defers Related Pins (0 collision)
      const ghEnv = { GITHUB_PAT: 'pat_test', GITHUB_REPOSITORY: 'owner/repo' };
      const ws2ActiveSql = createMockSql((q, params) => {
        if (/SELECT DISTINCT workspace_id::int AS workspace_id[\s\S]*FROM newborn_runs/i.test(q)) {
          return params.includes(1) ? [] : [{ workspace_id: 2 }];
        }
        return [];
      });
      const beforeColl = dispatches.length;
      const collRes = await runOvernightTailDrain(ws2ActiveSql, { workspaceId: 1, globalHandoff: true, env: ghEnv, nowMs: Date.parse('2026-12-21T03:30:00Z') });
      assert.deepEqual([collRes.stage, collRes.handoff_to_related_pins, collRes.global_handoff, collRes.related_pins.deferred], ['newborn_rehunt_active', false, true, true]);
      assert.equal(dispatches.length, beforeColl, 'Active WS2 Newborn must block global Related Pins launch');

      // 3c. P1-2 WS1 empty & 0 global Newborn active, WS2 has queued Related Pins -> globalHandoff drains WS2; single-WS does NOT
      const ws2SeedSql = createMockSql((q, params) => {
        if (/INSERT INTO cluster_seeds/i.test(q)) return (params.find(Array.isArray) || []).map((pin_id) => ({ pin_id }));
        if (/FROM campaign_pin_graph_seeds cpgs/i.test(q)) {
          return params.includes(1) ? [] : [{ workspace_id: 2, pin_id: '777777777777', workspace_pin_graph_rules: { max_pages: 10 } }];
        }
        return [];
      });
      const singleRes = await runOvernightTailDrain(ws2SeedSql, { workspaceId: 1, globalHandoff: false, env: ghEnv, nowMs: Date.parse('2026-12-21T03:30:00Z') });
      assert.deepEqual([singleRes.stage, singleRes.related_pins.dispatched_count], ['idle', 0]);
      const globalRes = await runOvernightTailDrain(ws2SeedSql, { workspaceId: 1, globalHandoff: true, env: ghEnv, nowMs: Date.parse('2026-12-21T03:30:00Z') });
      assert.deepEqual([globalRes.stage, globalRes.handoff_to_related_pins, globalRes.global_handoff, globalRes.related_pins.dispatched_count], ['related_pins_drain', true, true, 1]);
      assert.match(dispatches.at(-1).url, /related-pins-crawler\.yml\/dispatches$/);
      assert.deepEqual([dispatches.at(-1).body.inputs.workspace_id, dispatches.at(-1).body.inputs.trigger_source], ['2', 'overnight_tail']);
    });

    // 4. HTTP POST /api/overnight/tail-drain/start enforces machine-only auth + rehunt_chain route enables globalHandoff
    const app = await createPooledTestApp({ sql: emptySql, env: { OVERNIGHT_TAIL_CUTOFF_UTC: '00:00' } });
    _resetLoginRateLimiterForTest();
    try {
      const session = await loginTestSession(app, { pin: TEST_SHIELD_PIN });
      const browserRes = await app.inject({
        method: 'POST',
        url: '/api/overnight/tail-drain/start',
        headers: { cookie: session.cookie, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json' },
        payload: '{}'
      });
      assert.equal(browserRes.statusCode, 403, 'Browser session must be blocked on machine-only /api/overnight/tail-drain/start');

      const machineRes = await app.inject({
        method: 'POST',
        url: '/api/overnight/tail-drain/start',
        headers: AUTH_HDR(1),
        payload: '{}'
      });
      assert.equal(machineRes.statusCode, 200);
      assert.equal(machineRes.json().cutoff_reached, true);
    } finally {
      _resetLoginRateLimiterForTest();
      await app.close();
    }

    // 4b. HTTP POST /api/newborn/scheduled-rehunt/trigger?source=rehunt_chain wires globalHandoff=true (blocks on WS2 active Newborn)
    const rehuntSql = createMockSql((q, params) => {
      if (/FROM workspaces/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', is_default: true }];
      if (/SELECT DISTINCT workspace_id::int AS workspace_id[\s\S]*FROM newborn_runs/i.test(q)) return params.includes(1) ? [] : [{ workspace_id: 2 }];
      return [];
    });
    const rehuntApp = await createPooledTestApp({ sql: rehuntSql, env: { OVERNIGHT_TAIL_CUTOFF_UTC: '08:00' } });
    const origDateNow = Date.now;
    try {
      Date.now = () => Date.parse('2026-12-21T03:30:00Z');
      const chainRes = await rehuntApp.inject({ method: 'POST', url: '/api/newborn/scheduled-rehunt/trigger?source=rehunt_chain&workspace_id=1', headers: AUTH_HDR(1), payload: '{}' });
      assert.equal(chainRes.statusCode, 200, chainRes.body);
      const cb = chainRes.json();
      assert.deepEqual([cb.stage, cb.handoff_to_related_pins, cb.related_pins?.deferred], ['newborn_rehunt_active', false, true]);
    } finally {
      Date.now = origDateNow;
      await rehuntApp.close();
    }

    // 5. Newborn consolidate chain-advance fires on completed|partial|partial_rate_limited|failed and NEVER on cancelled
    for (const [shardStatus, expectChain] of [
      ['completed', true],
      ['partial_timeout', true],
      ['partial_rate_limited', true],
      ['failed', true],
      ['cancelled', false]
    ]) {
      const chainUrls = [];
      const consSql = createMockSql((q) => {
        if (/FROM newborn_runs/i.test(q) && /WHERE id =/i.test(q)) {
          return [{
            id: 950, workspace_id: 1, folder_id: 10, run_type: 'scheduled_rehunt',
            status: shardStatus === 'cancelled' ? 'cancelled' : 'running',
            cancel_requested_at: shardStatus === 'cancelled' ? '2026-12-21T02:00:00Z' : null,
            shards_total: 1, shards_completed: shardStatus === 'failed' ? 0 : 1, shards_failed: shardStatus === 'failed' ? 1 : 0,
            selected_keywords: ['linen lamp'], seed_queries: ['linen lamp'], surfaces_used: ['pin_serp_capsules'],
            telemetry: { resume_attempt: 3, shards: { '0': { status: shardStatus, scrolled_pins: 5 } } }
          }];
        }
        if (/FROM newborn_run_candidates/i.test(q)) return [{ verified_winners: 0, golden_pins_count: 0, db_net_new_pins: 0 }];
        if (/FROM newborn_run_work_items/i.test(q)) return [{ total_work_items: 1, pending_work_items: shardStatus === 'completed' ? 0 : 1, completed_work_items: shardStatus === 'completed' ? 1 : 0, completed_keywords: shardStatus === 'completed' ? ['linen lamp'] : [] }];
        return [];
      });
      await consolidateNewbornDbRun(consSql, {
        runId: 950, requestedWid: 1, nowMs: Date.parse('2026-12-21T03:00:00Z'),
        env: { APP_PUBLIC_URL: 'https://pae.example.test', API_SECRET_KEY: TEST_API_KEY },
        fetchImpl: async (url) => { chainUrls.push(String(url)); return okJson({ success: true }); }
      });
      assert.equal(
        chainUrls.some((u) => u.includes('/api/newborn/scheduled-rehunt/trigger?source=rehunt_chain')),
        expectChain,
        `shardStatus=${shardStatus}: expected rehunt_chain=${expectChain}, urls=${JSON.stringify(chainUrls)}`
      );
    }
  });
});

describe('142.5 [Lock #5D] Standalone Stage 6 maintenance-retention.mjs', () => {
  it('defaults to 120s budget, clamps PG_POOL_MAX to 1..4, analyzes all 34 hot tables, and keeps total_deleted distinct from total_nullified', async () => {
    assert.equal(DEFAULT_MAINTENANCE_BUDGET_MS, 120_000);
    assert.equal(HOT_ANALYZE_TABLES.length, 34);
    assert.deepEqual(parseMaintenanceRetentionArgs([], {}).timeBudgetMs, 120_000);
    assert.deepEqual([parseMaintenanceRetentionArgs([], { PG_POOL_MAX: '4' }).poolMax, parseMaintenanceRetentionArgs([], { PG_POOL_MAX: '99' }).poolMax], [4, 4]);

    const maintSql = createMockSql((q) => {
      if (/WHERE retention_enabled = TRUE/i.test(q)) return [{ workspace_id: 1, retention_days: 95 }];
      if (/UPDATE workspace_newborn_pins[\s\S]*last_run_id\s*=\s*NULL/i.test(q)) return [{ cnt: 11 }];
      if (/DELETE FROM keyword_serp_positions/i.test(q)) return [{ cnt: 5 }];
      return [];
    });
    const out = await runMaintenanceRetention({ sql: maintSql, argv: [], env: {} });
    assert.deepEqual([out.analyzed_tables, out.total_deleted, out.total_nullified], [34, 5, 11]);
    assert.equal(maintSql.calls.filter((c) => /^\s*ANALYZE\b/i.test(c.sql)).length, 3, 'Must execute all 3 batched ANALYZE statements');
  });
});
